/**
 * 运行时自卫反击、主人协同接战感知与 P2 受限战斗协调器（`CombatCoordinator`）。
 *
 * 职责边界：
 *   1. 管理玩家停手/恢复指令过滤（含汉语与英语否定前置词，防误判）；
 *   2. 监听主人玩家受伤（`entityHurt` + `_client damage_event` 配对去噪）、挥手接敌（`entitySwingArm`）
 *      与 `>= 2` 非苦力怕敌怪围攻感知，结合自身近期受击状态产生可撤回的触发信号；
 *   3. 为 `api.sense.combatReadiness` 与 `mc-world-view` 提供只读、无副作用的态势评估视图；
 *   4. 管理带单调令牌与单槽 Promise 跟踪的 P2 有界战斗协程（单次 <= 10s，连战次数有界防死循环），
 *      严格服从 P0 急停 / P1 毫秒反射 / 模式切换 / 停止脚本 / 销毁停机抢占，绝不跨过 `creeper` 红线。
 */

import {
  classifyMcEntity,
  type BotEntityLike,
  type BotLike,
} from '../connection/bot-session.js';
import {
  clampMcCodepoints,
  formatMcReadableName,
  sanitizeMcSingleLineText,
} from '../perception/narrative.js';
import {
  assessBotCombatReadiness,
  isBossThreatName,
  isRangedHostile,
  selectBestMeleeWeapon,
  type CombatReadinessResult,
} from '../primitives/combat-readiness.js';
import type { CombatAssistTacticOutcome as TacticAssistRunOutcome } from '../combat/tactic-runtime.js';
import {
  followEntity,
  type CerebellumMovementBackend,
  type MoveContext,
} from '../primitives/movement.js';
import {
  waitAbortable,
  type BodyPosition,
  type Json as PrimitiveJson,
  type PrimitiveContext,
  type PrimitiveResult,
  type ResolvedEntityPosition,
} from '../primitives/types.js';
import {
  attackHostileEntity,
  defendWithShield,
  equipItem,
  type McBotLike,
} from '../primitives/world.js';
import {
  HandActionLockError,
  linkAbortSignals,
  type HandActionOptions,
} from '../primitives/timeout-guard.js';
import type { Json as SandboxJson } from '../sandbox/index.js';
import type { ResourceArbiter } from '../cerebellum/arbiter/index.js';
import type { ArbiterLease } from '../cerebellum/types.js';
import {
  McSupervisor,
  normalizeMcBlockName,
  type SupervisorPos,
} from './supervisor.js';

function hasActionableRetreatThreat(r: CombatReadinessResult): boolean {
  return (
    (r.action === 'retreat' || r.creeperWithinRedline) &&
    (r.nearestThreatPosition !== null || r.nearestCreeperPosition !== null || r.creeperWithinRedline)
  );
}

export interface OwnerCombatRecord {
  readonly ownerHandle: string | null;
  readonly ownerName: string;
  readonly ownerPosition: BodyPosition | null;
  readonly reason: 'owner_hurt' | 'owner_swing' | 'owner_crowded';
  readonly targetHandle: string | null;
  readonly triggeredAtMs: number;
  readonly expiresAtMs: number;
}

export interface RecentHostileAttackRecord {
  readonly handle: string | null;
  readonly name: string;
  readonly atMs: number;
  readonly expiresAtMs: number;
}

export interface CombatRunToken {
  readonly seq: number;
  active: boolean;
  readonly abortController: AbortController;
}

export interface OwnerEntitySummary {
  readonly handle: string | null;
  readonly name: string;
  readonly position: BodyPosition | null;
}

export interface VisibleOwnerLocation {
  readonly handle: string | null;
  readonly name: string;
  readonly position: BodyPosition;
  readonly distance: number;
}

export interface RecentAttackerSummary {
  readonly handle: string | null;
  readonly name: string;
  readonly ageMs: number;
  readonly distance: number | null;
}

export interface CombatEvaluationContext {
  readonly readiness: CombatReadinessResult;
  readonly ownerInCombat: boolean;
  readonly ownerCombatReason: string | null;
  readonly ownerDistance: number | null;
  readonly ownerPosition: BodyPosition | null;
  readonly ownerName: string | null;
  readonly suppressed: boolean;
  readonly recentAttacker: RecentAttackerSummary | null;
  readonly shouldInterject: boolean;
}

export interface CombatActionRecordInput {
  readonly activityName: string;
  readonly kind: 'safety';
  readonly collapseKey: string;
  readonly summary: string;
  readonly count: number;
  readonly outcome: 'completed';
  readonly salience: 'normal';
}

export interface CombatCoordinatorDeps {
  readonly entityId: string;
  readonly now: () => number;
  readonly supervisor: McSupervisor;
  readonly arbiter?: ResourceArbiter;
  readonly resolveEntityCerebellumBackend?: () => CerebellumMovementBackend | null | undefined;
  readonly getAutonomyAnchor: () => BodyPosition | null;
  readonly guardRadiusOrBlock: (activityFallback: string, targetPos: SupervisorPos) => SandboxJson | null;
  readonly getBotRaw: () => BotLike | null;
  readonly getAdaptedBot: () => McBotLike | null;
  readonly getScopedBot: (token: CombatRunToken) => McBotLike;
  readonly isOperational: () => boolean;
  readonly isReflexActive: () => boolean;
  readonly isWatchdogRecovering: () => boolean;
  readonly getWatchdogRecoveryEpoch: () => number;
  readonly isUserAccount: ((name: string) => boolean) | undefined;
  readonly isSelfSpeaker: (name: string) => boolean;
  readonly isEntityVisibleForPerception?: (
    handle: string | undefined,
    pos: BodyPosition | undefined,
  ) => boolean;
  readonly locateOwnerPlayer: (preferredName?: string) => VisibleOwnerLocation | null;
  readonly selfPosition: () => BodyPosition | null;
  readonly resolveEntityPosition: (handle: string) => ResolvedEntityPosition | null;
  readonly resolveEntityByHandleOrName: (ref: string) => { position: { x: number; y: number; z: number } } | null;
  readonly maxViewDistance?: () => number;
  readonly withHandAction: <T>(fn: (holdSignal?: AbortSignal) => Promise<T>, opts?: HandActionOptions) => Promise<T>;
  readonly trackMoveOp: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly executeGuardedStepBack: (params: {
    readonly bot: McBotLike;
    readonly awayFrom: BodyPosition | null;
    readonly distance?: number;
    readonly makePrimCtx: (budgetMs: number, callSignal?: AbortSignal) => PrimitiveContext;
    readonly callSignal?: AbortSignal;
    readonly stopOnBlock?: boolean;
  }) => Promise<SandboxJson>;
  readonly stopBotMovement: (bot: McBotLike | BotLike | null) => void;
  readonly safeDeactivateItem: (bot: McBotLike | BotLike | null) => void;
  readonly getActiveActivityName: () => string;
  readonly isForageActiveMode?: () => boolean;
  readonly canPreemptForRuntimeCombat?: (trigger: 'self_hit' | 'owner_combat') => boolean;
  readonly getModeGeneration: () => number;
  readonly enqueueBehaviorOp: (fn: () => Promise<void>) => Promise<void>;
  readonly suspendForageForCombat?: (token: CombatRunToken) => Promise<number>;
  readonly suspendActiveForCombat?: (
    token: CombatRunToken,
    trigger: 'self_hit' | 'owner_combat',
  ) => Promise<{ readonly ok: boolean; readonly expectedGen: number | null }>;
  readonly reconcileIdleAfterCombat?: () => void;
  readonly resumeSuspendedForageAfterCombat?: (expectedGen: number) => void;
  readonly resumeSuspendedModeAfterCombat?: (expectedGen: number) => void;
  readonly publishStateNow: (force?: boolean) => void;
  readonly emitActionRecord: (rec: CombatActionRecordInput) => void;
  readonly emitMilestone: (params: {
    readonly category: 'player.in_combat';
    readonly content: string;
    readonly nowMs: number;
    readonly eventKey: string;
    readonly sourceActorId?: string | null;
    readonly extraMeta?: Readonly<Record<string, unknown>>;
  }) => void;
  readonly reportIsolatedError: (err: unknown, context: string) => void;
  readonly getSelfHealth?: () => number | null;
  readonly runCombatAssistTactic?: (input: {
    readonly maxDurationMs: number;
    readonly ownerName?: string;
    readonly triggeredByOwner: boolean;
    readonly initialTargetHandle: string | null;
    readonly signal: AbortSignal;
  }) => Promise<TacticAssistRunOutcome>;
  readonly recordCombatAssistTrial?: (input: {
    readonly expId: string;
    readonly context: Readonly<Record<string, unknown>>;
    readonly outcome: 'success' | 'partial' | 'failure' | 'died' | 'timeout' | 'crashed';
    readonly damageTaken: number;
    readonly hpDelta: number;
    readonly durationMs: number;
    readonly attacksIssued: number;
    readonly shieldBlocks: number;
    readonly retreats: number;
    readonly triggeredByOwner: boolean;
    readonly timelineText: string;
  }) => Promise<void> | void;
}

const STOP_COMBAT_RE =
  /(?:(?:别|不要|不用|不准|停止|停下|先别)(?:再|乱|去|帮我|帮忙|帮|一起|主动)*(?:打(?:架|怪|它|他|了)?(?![扰招呼])|攻击|动手|反击|出手|参战)|停手|停火|快退|退后|撤回来?|住手|先别动|收回武器|(?:stop|don'?t|do\s+not|never)\s*(?:(?:help|assist)\s*(?:me\s*)?)?(?:fighting|attacking|fight|attack|combat|engage|hit(?:ting)?)|stand\s*down|back\s*off|hold\s*(?:your\s*)?fire|cease\s*fire)/i;
const RESUME_COMBAT_RE =
  /(?:帮我打|帮忙打|帮打|打怪|迎战|上吧|保护我|继续打|恢复(?:战斗|反击|护主)|help\s*me\s*fight|defend\s*me|attack\s*them|resume\s*combat)/i;

const COMBAT_COOLDOWN_MS = 2_500;
const COCOMBAT_EXTENDED_BACKOFF_MS = 15_000;
const MAX_CONSECUTIVE_COCOMBAT_EPISODES = 2;
const NON_HOSTILE_HURT_DEDUP_MS = 600;
const SOURCELESS_OWNER_HURT_HOSTILE_RADIUS = 6.0;
const SOURCELESS_OWNER_HURT_MAX_DY = 4.0;
const OWNER_ASSIST_MAX_DISTANCE = 20;
const OWNER_ASSIST_MAX_DY = 6;
const OWNER_COMBAT_MILESTONE_COOLDOWN_MS = 45_000;
const OWNER_SWING_HOSTILE_RADIUS = 4.5;
const OWNER_SWING_MAX_DY = 2.5;
const OWNER_CROWDING_MAX_DY = 4.0;
const OWNER_LIGHT_HURT_HP_THRESHOLD = 14;
const OWNER_RECENT_HIT_WINDOW_MS = 10_000;
const EXTERNAL_INTERRUPT_REASONS: ReadonlySet<string> = new Set([
  'interrupted',
  'player_stop_combat',
  'halt',
  'halted',
  'reflex-active',
  'call-timeout',
  'disposed',
  'respawning',
  'body-not-live',
  'owner_left',
  'dimension_change',
  'set-mode',
  'mode-or-behavior',
  'run-behavior',
  'stop-behavior',
  'reset',
]);

export function isPlayerStopCombatMessage(text: string): boolean {
  const clean = sanitizeMcSingleLineText(text);
  if (clean === '') return false;
  return STOP_COMBAT_RE.test(clean);
}

export function isPlayerResumeCombatMessage(text: string): boolean {
  const clean = sanitizeMcSingleLineText(text);
  if (clean === '') return false;
  if (STOP_COMBAT_RE.test(clean)) return false;
  return RESUME_COMBAT_RE.test(clean);
}

export function ownEntityLookup(
  entities: Readonly<Record<string, unknown>> | null | undefined,
  handle: string,
): (BotEntityLike & { readonly id?: unknown }) | null {
  if (!entities) return null;
  if (Object.hasOwn(entities, handle)) {
    const direct = entities[handle];
    if (direct && typeof direct === 'object') {
      return direct as BotEntityLike & { readonly id?: unknown };
    }
  }
  for (const key of Object.keys(entities)) {
    const raw = entities[key];
    if (!raw || typeof raw !== 'object') continue;
    const ent = raw as BotEntityLike & { readonly id?: unknown };
    if (ent.id !== undefined && ent.id !== null && String(ent.id) === handle) {
      return ent;
    }
  }
  return null;
}

export class CombatCoordinator {
  readonly #deps: CombatCoordinatorDeps;
  #ownerCombatState: OwnerCombatRecord | null = null;
  #recentHostileAttack: RecentHostileAttackRecord | null = null;
  #lastOwnerCombatWakeAtMs = Number.NEGATIVE_INFINITY;
  #combatSuppressedUntilMs = Number.NEGATIVE_INFINITY;
  #combatAssistCooldownUntilMs = Number.NEGATIVE_INFINITY;
  #coCombatBackoffUntilMs = Number.NEGATIVE_INFINITY;
  #coCombatBurstCount = 0;
  #lastCombatAssistEndedAtMs = Number.NEGATIVE_INFINITY;
  #combatAssistStopRequested = false;
  #forageCombatPreempting = false;
  #suppressResumeAfterCancel = false;
  #cancelPreemptSeq = 0;
  #preemptTaskCounter = 0;
  #activePreemptTaskSeq: number | null = null;
  #runtimeCombatSeq = 0;
  #runtimeCombatToken: CombatRunToken | null = null;
  #runtimeCombatPromise: Promise<void> | null = null;
  #activeLoopSeq = 0;
  #activeLoopToken: {
    readonly seq: number;
    active: boolean;
    readonly abortController: AbortController;
  } | null = null;
  #activeLoopPromise: Promise<SandboxJson> | null = null;
  readonly #recentOwnerNonHostileDamageAt = new Map<string, number>();
  readonly #ownerRecentHostileHitTimes: number[] = [];

  constructor(deps: CombatCoordinatorDeps) {
    this.#deps = deps;
  }

  isSuppressed(nowMs = this.#deps.now()): boolean {
    return nowMs < this.#combatSuppressedUntilMs;
  }

  isRuntimeCombatActive(): boolean {
    return this.#runtimeCombatToken !== null && this.#runtimeCombatToken.active;
  }

  hasActiveCombatLoop(): boolean {
    return (
      (this.#activeLoopToken !== null && this.#activeLoopToken.active) ||
      this.#activeLoopPromise !== null
    );
  }

  isCombatPreempting(): boolean {
    return this.#forageCombatPreempting;
  }

  isForagePreempting(): boolean {
    return this.#forageCombatPreempting;
  }

  isCombatAssistActive(): boolean {
    return (
      this.isRuntimeCombatActive() ||
      this.hasActiveCombatLoop() ||
      this.#forageCombatPreempting
    );
  }

  hasRecentHostileAttack(nowMs = this.#deps.now()): boolean {
    const rec = this.#recentHostileAttack;
    return rec !== null && nowMs < rec.expiresAtMs && !this.isSuppressed(nowMs);
  }

  suppressByPlayer(nowMs: number): boolean {
    const wasActive =
      this.isRuntimeCombatActive() || this.hasActiveCombatLoop() || this.#forageCombatPreempting;
    this.#combatSuppressedUntilMs = nowMs + 60_000;
    this.#combatAssistStopRequested = true;
    this.#ownerCombatState = null;
    this.#recentHostileAttack = null;
    this.#ownerRecentHostileHitTimes.length = 0;
    this.#coCombatBurstCount = 0;
    // 玩家叫停战斗只中止当前反击/协同，允许之前挂起的日常模式（如 forage）继续恢复
    this.#cancelPreemptSeq += 1;
    if (this.#activeLoopToken !== null) {
      this.#activeLoopToken.active = false;
      try {
        this.#activeLoopToken.abortController.abort(new Error('player_stop_combat'));
      } catch {
        /* ignore */
      }
    }
    return wasActive;
  }

  resumeByPlayer(): void {
    this.#combatSuppressedUntilMs = Number.NEGATIVE_INFINITY;
    this.#combatAssistStopRequested = false;
  }

  clearOwnerOnPlayerLeft(leftName: string): void {
    const clean = leftName.trim().toLowerCase();
    if (clean === '') return;
    if (this.#ownerCombatState !== null && this.#ownerCombatState.ownerName.toLowerCase() === clean) {
      this.#ownerCombatState = null;
      this.#coCombatBurstCount = 0;
      if ((this.isRuntimeCombatActive() || this.hasActiveCombatLoop()) && !this.hasRecentHostileAttack()) {
        this.#abortActiveLoop('owner_left');
      }
    }
    this.#recentOwnerNonHostileDamageAt.delete(clean);
  }

  clearOnDimensionChange(): void {
    this.#ownerCombatState = null;
    this.#recentHostileAttack = null;
    this.#recentOwnerNonHostileDamageAt.clear();
    this.#ownerRecentHostileHitTimes.length = 0;
    this.#coCombatBurstCount = 0;
    this.#coCombatBackoffUntilMs = Number.NEGATIVE_INFINITY;
    this.#abortActiveLoop('dimension_change');
  }

  cancelRuntimeCombatAssist(reason = 'cancelled'): boolean {
    const wasActive =
      this.isRuntimeCombatActive() || this.hasActiveCombatLoop() || this.#forageCombatPreempting;
    this.#suppressResumeAfterCancel = true;
    this.#forageCombatPreempting = false;
    this.#activePreemptTaskSeq = null;
    if (reason === 'stop-behavior') {
      this.#ownerCombatState = null;
      this.#recentHostileAttack = null;
    }
    this.#cancelInternal(reason);
    return wasActive;
  }

  async awaitRuntimeCombatAssist(): Promise<void> {
    while (this.#runtimeCombatPromise !== null || this.#activeLoopPromise !== null) {
      if (this.#runtimeCombatPromise !== null) {
        await this.#runtimeCombatPromise.catch(() => {});
      }
      if (this.#activeLoopPromise !== null) {
        await this.#activeLoopPromise.catch(() => {});
      }
    }
  }

  reset(clearSuppression = false): void {
    this.#ownerCombatState = null;
    this.#recentHostileAttack = null;
    this.#recentOwnerNonHostileDamageAt.clear();
    this.#ownerRecentHostileHitTimes.length = 0;
    this.#coCombatBurstCount = 0;
    this.#coCombatBackoffUntilMs = Number.NEGATIVE_INFINITY;
    this.#suppressResumeAfterCancel = true;
    this.#forageCombatPreempting = false;
    this.#activePreemptTaskSeq = null;
    this.#cancelInternal('reset');
    if (clearSuppression) {
      this.#combatSuppressedUntilMs = Number.NEGATIVE_INFINITY;
      this.#combatAssistStopRequested = false;
    }
  }

  #abortActiveLoop(reason: string): void {
    if (this.#activeLoopToken !== null) {
      this.#activeLoopToken.active = false;
      try {
        this.#activeLoopToken.abortController.abort(new Error(reason));
      } catch {
        /* ignore */
      }
    }
  }

  #cancelInternal(reason: string): void {
    this.#cancelPreemptSeq += 1;
    this.#abortActiveLoop(reason);
    if (this.#runtimeCombatToken !== null) {
      this.#runtimeCombatToken.active = false;
      try {
        this.#runtimeCombatToken.abortController.abort(new Error(reason));
      } catch {
        /* ignore */
      }
      this.#runtimeCombatToken = null;
    }
  }

  recordBotHostileHit(sourceHandle: string | null, normName: string, nowMs: number): void {
    if (this.isSuppressed(nowMs)) return;
    this.#recentHostileAttack = {
      handle: sourceHandle,
      name: normName || 'hostile',
      atMs: nowMs,
      expiresAtMs: nowMs + 10_000,
    };
    this.#coCombatBurstCount = 0;
    this.#coCombatBackoffUntilMs = Number.NEGATIVE_INFINITY;

    // 武装且处于可读状态时，受击后立即触发事件驱动 P2 自卫反击（不必等待下一次慢轮询）
    if (
      !this.isCombatAssistActive() &&
      this.#deps.isOperational() &&
      !this.#deps.isReflexActive() &&
      this.#canPreemptForCombat('self_hit')
    ) {
      const ctx = this.evaluateReadinessContext();
      if (this.isReadyForSelfDefensePreempt(ctx)) {
        void this.maybePreemptForCombat('self_hit');
      }
    }
  }

  #canPreemptForCombat(trigger: 'self_hit' | 'owner_combat'): boolean {
    if (this.#deps.canPreemptForRuntimeCombat !== undefined) {
      return this.#deps.canPreemptForRuntimeCombat(trigger);
    }
    return this.#deps.isForageActiveMode?.() === true;
  }

  async #suspendForCombat(
    token: CombatRunToken,
    trigger: 'self_hit' | 'owner_combat',
  ): Promise<{ readonly ok: boolean; readonly expectedGen: number | null }> {
    if (this.#deps.suspendActiveForCombat !== undefined) {
      return await this.#deps.suspendActiveForCombat(token, trigger);
    }
    if (this.#deps.suspendForageForCombat !== undefined) {
      const gen = await this.#deps.suspendForageForCombat(token);
      return gen >= 0 ? { ok: true, expectedGen: gen } : { ok: false, expectedGen: null };
    }
    return { ok: false, expectedGen: null };
  }

  #resumeModeAfterCombat(expectedGen: number): void {
    if (this.#deps.resumeSuspendedModeAfterCombat !== undefined) {
      this.#deps.resumeSuspendedModeAfterCombat(expectedGen);
      return;
    }
    this.#deps.resumeSuspendedForageAfterCombat?.(expectedGen);
  }

  isReadyForSelfDefensePreempt(ctx = this.evaluateReadinessContext()): boolean {
    return (
      !ctx.suppressed &&
      ctx.recentAttacker !== null &&
      ctx.readiness.weaponTier >= 2 &&
      (ctx.readiness.action === 'engage' || ctx.readiness.action === 'skirmish_assist') &&
      ctx.readiness.recommendedTarget !== null &&
      !ctx.readiness.creeperWithinRedline
    );
  }

  isOwnerEntityName(name: string): boolean {
    const clean = name.trim();
    if (clean === '' || this.#deps.isSelfSpeaker(clean)) return false;
    if (this.#deps.isUserAccount !== undefined) {
      try {
        return this.#deps.isUserAccount(clean) === true;
      } catch {
        return false;
      }
    }
    return true;
  }

  resolveOwnerEntityInfo(rawEntity: unknown): OwnerEntitySummary | null {
    if (rawEntity === null || rawEntity === undefined || typeof rawEntity !== 'object') return null;
    const ent = rawEntity as BotEntityLike & {
      readonly id?: unknown;
      readonly username?: unknown;
      readonly displayName?: unknown;
      readonly name?: unknown;
      readonly position?: { readonly x?: unknown; readonly y?: unknown; readonly z?: unknown };
    };
    const selfId = this.#deps.getBotRaw()?.entity?.id;
    if (selfId !== undefined && ent.id !== undefined && String(ent.id) === String(selfId)) {
      return null;
    }
    if (classifyMcEntity(ent) !== 'player') return null;
    const rawName =
      typeof ent.username === 'string' && ent.username.trim() !== ''
        ? ent.username.trim()
        : typeof ent.displayName === 'string' && ent.displayName.trim() !== ''
          ? ent.displayName.trim()
          : typeof ent.name === 'string' && ent.name.trim() !== ''
            ? ent.name.trim()
            : '';
    if (!this.isOwnerEntityName(rawName)) return null;
    const p = ent.position;
    const position =
      p &&
      typeof p.x === 'number' &&
      Number.isFinite(p.x) &&
      typeof p.y === 'number' &&
      Number.isFinite(p.y) &&
      typeof p.z === 'number' &&
      Number.isFinite(p.z)
        ? { x: p.x, y: p.y, z: p.z }
        : null;
    const handle = ent.id !== undefined && ent.id !== null ? String(ent.id) : null;
    return { handle, name: rawName, position };
  }

  resolveOwnerByEntityId(entityId: number): OwnerEntitySummary | null {
    const bot = this.#deps.getBotRaw();
    if (bot === null || !bot.entities || !Number.isFinite(entityId)) return null;
    const found = ownEntityLookup(bot.entities, String(entityId));
    if (found === null) return null;
    return this.resolveOwnerEntityInfo(found);
  }

  recordOwnerNonHostileDamage(ownerKey: string, nowMs: number): void {
    const clean = ownerKey.trim().toLowerCase();
    if (clean === '') return;
    for (const [k, ts] of this.#recentOwnerNonHostileDamageAt.entries()) {
      if (nowMs - ts >= NON_HOSTILE_HURT_DEDUP_MS * 2) {
        this.#recentOwnerNonHostileDamageAt.delete(k);
      }
    }
    this.#recentOwnerNonHostileDamageAt.set(clean, nowMs);
  }

  #wasRecentNonHostileDamage(ownerInfo: OwnerEntitySummary, nowMs: number): boolean {
    const key = ownerInfo.name.trim().toLowerCase();
    if (key === '') return false;
    const ts = this.#recentOwnerNonHostileDamageAt.get(key);
    if (ts !== undefined) {
      if (nowMs - ts < NON_HOSTILE_HURT_DEDUP_MS) {
        return true;
      }
      this.#recentOwnerNonHostileDamageAt.delete(key);
    }
    return false;
  }

  #readEntityHealth(ent: unknown): number | null {
    if (ent === null || ent === undefined || typeof ent !== 'object') return null;
    const rec = ent as Record<string, unknown>;
    if (typeof rec['health'] === 'number' && Number.isFinite(rec['health'])) {
      return rec['health'];
    }
    const meta = rec['metadata'];
    if (meta !== null && meta !== undefined && typeof meta === 'object') {
      const raw = Array.isArray(meta) ? meta[9] : (meta as Record<string, unknown>)['9'];
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw;
      }
    }
    return null;
  }

  #ownerRangeFromSelf(
    ownerPos: BodyPosition | null,
  ): { readonly dist: number; readonly dy: number } | null {
    const selfPos = this.#deps.selfPosition();
    const pos = ownerPos ?? this.#deps.locateOwnerPlayer()?.position ?? null;
    if (
      selfPos === null ||
      pos === null ||
      !Number.isFinite(selfPos.x) ||
      !Number.isFinite(selfPos.y) ||
      !Number.isFinite(selfPos.z) ||
      !Number.isFinite(pos.x) ||
      !Number.isFinite(pos.y) ||
      !Number.isFinite(pos.z)
    ) {
      return null;
    }
    return {
      dist: Math.hypot(pos.x - selfPos.x, pos.y - selfPos.y, pos.z - selfPos.z),
      dy: Math.abs(pos.y - selfPos.y),
    };
  }

  #isOwnerWithinAssistRange(ownerPos: BodyPosition | null): boolean {
    const range = this.#ownerRangeFromSelf(ownerPos);
    return (
      range !== null &&
      range.dist <= OWNER_ASSIST_MAX_DISTANCE &&
      range.dy <= OWNER_ASSIST_MAX_DY
    );
  }

  #hasClearLineBetween(posA: BodyPosition, posB: BodyPosition): boolean {
    const bot = this.#deps.getBotRaw();
    const blockAt =
      bot !== null
        ? (bot as { readonly blockAt?: (p: unknown) => { readonly name?: unknown; readonly boundingBox?: unknown } | null }).blockAt
        : undefined;
    if (bot === null || typeof blockAt !== 'function') {
      return true;
    }
    const ax = posA.x;
    const ay = posA.y + 1.4;
    const az = posA.z;
    const bx = posB.x;
    const by = posB.y + 1.0;
    const bz = posB.z;
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (!Number.isFinite(len) || len <= 1.0) {
      return true;
    }
    const startCx = Math.floor(ax);
    const startCy = Math.floor(ay);
    const startCz = Math.floor(az);
    const endCx = Math.floor(bx);
    const endCy = Math.floor(by);
    const endCz = Math.floor(bz);
    const posCtor = bot.entity?.position?.constructor as
      | (new (x: number, y: number, z: number) => unknown)
      | undefined;
    const visited = new Set<string>();
    for (let t = 0.5; t < len - 0.5; t += 0.5) {
      const ratio = t / len;
      const cx = Math.floor(ax + dx * ratio);
      const cy = Math.floor(ay + dy * ratio);
      const cz = Math.floor(az + dz * ratio);
      if (
        (cx === startCx && cy === startCy && cz === startCz) ||
        (cx === endCx && cy === endCy && cz === endCz)
      ) {
        continue;
      }
      const key = `${cx},${cy},${cz}`;
      if (visited.has(key)) continue;
      visited.add(key);
      let blk: { readonly name?: unknown; readonly boundingBox?: unknown } | null = null;
      try {
        const arg =
          typeof posCtor === 'function' && posCtor !== Object
            ? new posCtor(cx, cy, cz)
            : { x: cx, y: cy, z: cz };
        blk = blockAt.call(bot, arg);
      } catch {
        blk = null;
      }
      if (!blk || blk.boundingBox !== 'block') continue;
      const name = normalizeMcBlockName(typeof blk.name === 'string' ? blk.name : '');
      if (
        name === '' ||
        name === 'air' ||
        name === 'cave_air' ||
        name === 'void_air' ||
        name === 'water' ||
        name === 'flowing_water' ||
        name === 'glass' ||
        name === 'tinted_glass' ||
        name.endsWith('_stained_glass') ||
        name === 'glass_pane' ||
        name.endsWith('_glass_pane') ||
        name.endsWith('_fence') ||
        name.endsWith('_fence_gate') ||
        name.endsWith('_leaves') ||
        name.endsWith('_door') ||
        name.endsWith('_trapdoor') ||
        name === 'iron_bars'
      ) {
        continue;
      }
      return false;
    }
    return true;
  }

  handleOwnerEntityHurt(hurtEntity: unknown, attackerEntity: unknown, nowMs: number): void {
    if (!this.#deps.isOperational()) return;
    const ownerInfo = this.resolveOwnerEntityInfo(hurtEntity);
    if (ownerInfo === null) return;
    if (this.isSuppressed(nowMs)) return;
    if (!this.#isOwnerWithinAssistRange(ownerInfo.position)) return;

    let targetHandle: string | null = null;
    if (attackerEntity !== null && attackerEntity !== undefined) {
      const attObj = attackerEntity as BotEntityLike & { readonly id?: unknown; readonly name?: unknown };
      const attCls = classifyMcEntity(attObj);
      if (attCls !== 'hostileMob') {
        return;
      }
      const attName = normalizeMcBlockName(typeof attObj.name === 'string' ? attObj.name : '');
      if (attName !== 'creeper') {
        targetHandle = attObj.id !== undefined && attObj.id !== null ? String(attObj.id) : null;
      }
    } else {
      // Mineflayer 4.39 entityHurt 常无明确攻击者（来自 entity_status(2)）；
      // 若同窗口已记录非敌对 damage_event（摔落/火焰/玩家误伤等）则直接忽略，
      // 否则要求主人 6m 且 |dy|<=4m 内确实贴身存在敌怪才归因交战。
      if (this.#wasRecentNonHostileDamage(ownerInfo, nowMs)) {
        return;
      }
      const closeConfirm = this.#findHostilesNearPos(
        ownerInfo.position,
        SOURCELESS_OWNER_HURT_HOSTILE_RADIUS,
        SOURCELESS_OWNER_HURT_MAX_DY,
      );
      if (closeConfirm.length === 0) {
        return;
      }
      const nonCreeper = closeConfirm.find((h) => !h.isCreeper);
      targetHandle = nonCreeper?.handle ?? null;
    }

    if (targetHandle === null) {
      const nearOwner = this.#findHostilesNearPos(ownerInfo.position, 16);
      const nonCreeper = nearOwner.find((h) => !h.isCreeper);
      targetHandle = nonCreeper?.handle ?? null;
    }

    while (
      this.#ownerRecentHostileHitTimes.length > 0 &&
      nowMs - this.#ownerRecentHostileHitTimes[0]! > OWNER_RECENT_HIT_WINDOW_MS
    ) {
      this.#ownerRecentHostileHitTimes.shift();
    }
    this.#ownerRecentHostileHitTimes.push(nowMs);
    const ownerHp = this.#readEntityHealth(hurtEntity);
    const closeHostilesCount = this.#findHostilesNearPos(
      ownerInfo.position,
      SOURCELESS_OWNER_HURT_HOSTILE_RADIUS,
      SOURCELESS_OWNER_HURT_MAX_DY,
    ).length;
    const isLightHealthyScratch =
      ownerHp !== null &&
      ownerHp > OWNER_LIGHT_HURT_HP_THRESHOLD &&
      this.#ownerRecentHostileHitTimes.length <= 1 &&
      closeHostilesCount < 2;

    this.#coCombatBurstCount = 0;
    this.#coCombatBackoffUntilMs = Number.NEGATIVE_INFINITY;
    this.markOwnerCombatState({
      ownerHandle: ownerInfo.handle,
      ownerName: ownerInfo.name,
      ownerPosition: ownerInfo.position,
      reason: 'owner_hurt',
      targetHandle,
      nowMs,
      ownerHp,
      emitWakeMilestone: !isLightHealthyScratch,
    });
  }

  handleOwnerSwingArm(swingEntity: unknown, nowMs: number): void {
    if (!this.#deps.isOperational()) return;
    const ownerInfo = this.resolveOwnerEntityInfo(swingEntity);
    if (ownerInfo === null || ownerInfo.position === null) return;
    if (this.isSuppressed(nowMs)) return;
    if (!this.#isOwnerWithinAssistRange(ownerInfo.position)) return;

    const closeHostiles = this.#findHostilesNearPos(
      ownerInfo.position,
      OWNER_SWING_HOSTILE_RADIUS,
      OWNER_SWING_MAX_DY,
    ).filter((h) => this.#hasClearLineBetween(ownerInfo.position!, h.position));
    if (closeHostiles.length === 0) return;
    const nonCreeper = closeHostiles.find((h) => !h.isCreeper);
    this.markOwnerCombatState({
      ownerHandle: ownerInfo.handle,
      ownerName: ownerInfo.name,
      ownerPosition: ownerInfo.position,
      reason: 'owner_swing',
      targetHandle: nonCreeper?.handle ?? null,
      nowMs,
      emitWakeMilestone: false,
    });
  }

  #findHostilesNearPos(
    pos: BodyPosition | null,
    maxDist: number,
    maxAbsDy?: number,
  ): {
    readonly handle: string | null;
    readonly name: string;
    readonly isCreeper: boolean;
    readonly distance: number;
    readonly position: BodyPosition;
  }[] {
    const bot = this.#deps.getBotRaw();
    if (pos === null || bot === null || !bot.entities) return [];
    const selfId = bot.entity?.id;
    const out: {
      readonly handle: string | null;
      readonly name: string;
      readonly isCreeper: boolean;
      readonly distance: number;
      readonly position: BodyPosition;
    }[] = [];
    for (const key of Object.keys(bot.entities)) {
      const raw = bot.entities[key];
      if (!raw || typeof raw !== 'object') continue;
      const e = raw as BotEntityLike & { readonly id?: unknown };
      if (selfId !== undefined && e.id === selfId) continue;
      if (classifyMcEntity(e) !== 'hostileMob') continue;
      const ep = e.position;
      if (!ep || !Number.isFinite(ep.x) || !Number.isFinite(ep.y) || !Number.isFinite(ep.z)) continue;
      if (maxAbsDy !== undefined && Math.abs(ep.y - pos.y) > maxAbsDy) continue;
      const d = Math.hypot(ep.x - pos.x, ep.y - pos.y, ep.z - pos.z);
      if (d > maxDist) continue;
      const normName = normalizeMcBlockName(typeof e.name === 'string' ? e.name : '');
      const handle = e.id !== undefined && e.id !== null ? String(e.id) : key;
      out.push({
        handle,
        name: normName || 'hostile',
        isCreeper: normName === 'creeper',
        distance: d,
        position: { x: ep.x, y: ep.y, z: ep.z },
      });
    }
    out.sort((a, b) => a.distance - b.distance);
    return out;
  }

  markOwnerCombatState(params: {
    readonly ownerHandle: string | null;
    readonly ownerName: string;
    readonly ownerPosition: BodyPosition | null;
    readonly reason: 'owner_hurt' | 'owner_swing' | 'owner_crowded';
    readonly targetHandle: string | null;
    readonly nowMs: number;
    readonly triggerForagePreempt?: boolean;
    readonly emitWakeMilestone?: boolean;
    readonly ownerHp?: number | null;
  }): void {
    const { nowMs } = params;
    if (!this.#deps.isOperational() || this.isSuppressed(nowMs)) {
      return;
    }

    this.#ownerCombatState = {
      ownerHandle: params.ownerHandle,
      ownerName: params.ownerName,
      ownerPosition: params.ownerPosition,
      reason: params.reason,
      targetHandle: params.targetHandle,
      triggeredAtMs: this.#ownerCombatState?.triggeredAtMs ?? nowMs,
      expiresAtMs: nowMs + 10_000,
    };

    const ownerRange = this.#ownerRangeFromSelf(params.ownerPosition);
    const ownerNearEnoughForWake =
      ownerRange !== null &&
      ownerRange.dist <= OWNER_ASSIST_MAX_DISTANCE &&
      ownerRange.dy <= OWNER_ASSIST_MAX_DY;
    if (
      params.emitWakeMilestone !== false &&
      params.reason !== 'owner_swing' &&
      ownerNearEnoughForWake &&
      nowMs - this.#lastOwnerCombatWakeAtMs >= OWNER_COMBAT_MILESTONE_COOLDOWN_MS
    ) {
      this.#lastOwnerCombatWakeAtMs = nowMs;
      const safeOwner = clampMcCodepoints(sanitizeMcSingleLineText(params.ownerName), 24) || '玩家';
      const distRounded = Math.max(1, Math.round(ownerRange.dist));
      const hpNote =
        params.ownerHp !== null && params.ownerHp !== undefined && Number.isFinite(params.ownerHp)
          ? `（约 ${Math.max(1, Math.round(params.ownerHp / 2))} 颗心）`
          : '';
      this.#deps.emitMilestone({
        category: 'player.in_combat',
        sourceActorId: params.ownerName,
        content: `[Minecraft] 注意到「${safeOwner}」在附近（约 ${distRounded} 格）与敌怪交战${hpNote}，可结合手头事务与自身状态决定是否搭把手。`,
        nowMs,
        eventKey: `narrative:${this.#deps.entityId}:player.in_combat:${nowMs}`,
        extraMeta: {
          player: params.ownerName,
          combatReason: params.reason,
          distance: distRounded,
        },
      });
    }

    if (params.triggerForagePreempt !== false && this.#canPreemptForCombat('owner_combat')) {
      void this.maybePreemptForCombat('owner_combat');
    }
  }

  #decayCoCombatBurstIfStale(nowMs: number): void {
    if (
      this.#coCombatBurstCount > 0 &&
      nowMs >= this.#coCombatBackoffUntilMs &&
      nowMs - this.#lastCombatAssistEndedAtMs >= COCOMBAT_EXTENDED_BACKOFF_MS
    ) {
      this.#coCombatBurstCount = 0;
    }
  }

  refreshOwnerCrowding(
    nowMs = this.#deps.now(),
    opts?: { readonly triggerForagePreempt?: boolean },
  ): void {
    this.#decayCoCombatBurstIfStale(nowMs);
    if (this.#ownerCombatState !== null && nowMs >= this.#ownerCombatState.expiresAtMs) {
      this.#ownerCombatState = null;
    }
    if (this.isSuppressed(nowMs)) {
      this.#ownerCombatState = null;
      return;
    }
    const bot = this.#deps.getBotRaw();
    if (bot === null || !bot.entities) return;
    const ownerInfo = this.#deps.locateOwnerPlayer();
    if (ownerInfo === null) {
      if (this.#ownerCombatState === null && nowMs >= this.#coCombatBackoffUntilMs) {
        this.#coCombatBurstCount = 0;
      }
      return;
    }
    if (!this.#isOwnerWithinAssistRange(ownerInfo.position)) {
      return;
    }

    const selfId = bot.entity?.id;
    const anchor = this.#deps.getAutonomyAnchor();
    let closestHandle: string | null = null;
    let closestDist = Infinity;
    let closeNonCreeperCount = 0;

    for (const key of Object.keys(bot.entities)) {
      const raw = bot.entities[key];
      if (!raw || typeof raw !== 'object') continue;
      const ent = raw as BotEntityLike & { readonly id?: unknown };
      if (selfId !== undefined && ent.id === selfId) continue;
      if (classifyMcEntity(ent) !== 'hostileMob') continue;
      const normName = normalizeMcBlockName(typeof ent.name === 'string' ? ent.name : '');
      if (normName === 'creeper') continue;
      const pos = ent.position;
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) continue;
      if (!this.#deps.supervisor.checkWithinAutonomyRadius(pos, anchor).ok) continue;
      if (Math.abs(pos.y - ownerInfo.position.y) > OWNER_CROWDING_MAX_DY) continue;
      const d = Math.hypot(
        pos.x - ownerInfo.position.x,
        pos.y - ownerInfo.position.y,
        pos.z - ownerInfo.position.z,
      );
      if (d <= 5.0) {
        closeNonCreeperCount += 1;
        if (d < closestDist) {
          closestDist = d;
          closestHandle = ent.id !== undefined && ent.id !== null ? String(ent.id) : key;
        }
      }
    }

    if (closeNonCreeperCount >= 2) {
      this.markOwnerCombatState({
        ownerHandle: ownerInfo.handle,
        ownerName: ownerInfo.name,
        ownerPosition: ownerInfo.position,
        reason: 'owner_crowded',
        targetHandle: closestHandle,
        nowMs,
        triggerForagePreempt: opts?.triggerForagePreempt ?? true,
      });
    } else if (
      this.#ownerCombatState === null &&
      closeNonCreeperCount === 0 &&
      nowMs >= this.#coCombatBackoffUntilMs
    ) {
      this.#coCombatBurstCount = 0;
    }
  }

  #peekActiveOwnerCombat(nowMs: number): OwnerCombatRecord | null {
    const rec = this.#ownerCombatState;
    if (rec === null || nowMs >= rec.expiresAtMs || this.isSuppressed(nowMs)) {
      return null;
    }
    return rec;
  }

  #peekRecentHostileAttacker(
    nowMs: number,
  ): (RecentAttackerSummary & { readonly rawDistance: number; readonly isBoss: boolean }) | null {
    const rec = this.#recentHostileAttack;
    if (rec === null || nowMs >= rec.expiresAtMs || this.isSuppressed(nowMs)) {
      return null;
    }
    const bot = this.#deps.getBotRaw();
    const selfPos = bot?.entity?.position;
    if (
      bot === null ||
      !selfPos ||
      !Number.isFinite(selfPos.x) ||
      !Number.isFinite(selfPos.y) ||
      !Number.isFinite(selfPos.z) ||
      !bot.entities
    ) {
      return null;
    }

    let resolvedPos: BodyPosition | null = null;
    let resolvedHandle = rec.handle;
    let resolvedName = rec.name;
    if (rec.handle !== null) {
      const ent = ownEntityLookup(bot.entities, rec.handle);
      const ep = ent?.position;
      if (
        !ent ||
        !ep ||
        !Number.isFinite(ep.x) ||
        !Number.isFinite(ep.y) ||
        !Number.isFinite(ep.z)
      ) {
        // 原袭击者已死亡或离开当前实体的可见范围，绝不顺延迁怒同种旁观怪
        return null;
      }
      resolvedPos = { x: ep.x, y: ep.y, z: ep.z };
      if (typeof ent.name === 'string' && ent.name.trim() !== '') {
        resolvedName = normalizeMcBlockName(ent.name);
      }
    } else {
      const selfId = bot.entity?.id;
      let bestDist = Infinity;
      for (const key of Object.keys(bot.entities)) {
        const raw = bot.entities[key];
        if (!raw || typeof raw !== 'object') continue;
        const e = raw as BotEntityLike & { readonly id?: unknown };
        if (selfId !== undefined && e.id === selfId) continue;
        if (classifyMcEntity(e) !== 'hostileMob') continue;
        const normName = normalizeMcBlockName(typeof e.name === 'string' ? e.name : '');
        if (normName === 'creeper') continue;
        if (rec.name !== 'hostile' && normName !== rec.name) continue;
        const ep = e.position;
        if (!ep || !Number.isFinite(ep.x) || !Number.isFinite(ep.y) || !Number.isFinite(ep.z)) continue;
        const d = Math.hypot(ep.x - selfPos.x, ep.y - selfPos.y, ep.z - selfPos.z);
        if (d < bestDist) {
          bestDist = d;
          resolvedPos = { x: ep.x, y: ep.y, z: ep.z };
          resolvedHandle = e.id !== undefined && e.id !== null ? String(e.id) : key;
          resolvedName = normName;
        }
      }
    }

    if (resolvedPos === null) return null;
    const guard = this.#deps.supervisor.checkWithinAutonomyRadius(resolvedPos, this.#deps.getAutonomyAnchor());
    if (!guard.ok) return null;
    const dist = Math.hypot(resolvedPos.x - selfPos.x, resolvedPos.y - selfPos.y, resolvedPos.z - selfPos.z);
    if (!Number.isFinite(dist) || dist > this.#maxCombatEvalDistance()) return null;

    return {
      handle: resolvedHandle,
      name: rec.name,
      ageMs: Math.max(0, nowMs - rec.atMs),
      distance: Math.round(dist * 100) / 100,
      rawDistance: dist,
      isBoss: isBossThreatName(resolvedName),
    };
  }

  #maxCombatEvalDistance(): number {
    const raw = this.#deps.maxViewDistance?.();
    const viewCap = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 24;
    return Math.max(4, Math.min(24, Math.floor(viewCap)));
  }

  /**
   * 纯只读态势评估（零副作用，不刷新状态亦不发里程碑/抢占），
   * 供 `api.sense.combatReadiness`、`mc-world-view` 与战斗循环共用。
   */
  evaluateReadinessContext(options?: {
    readonly ownerName?: string;
    readonly maxDistance?: number;
    readonly ownerCombatOverride?: boolean;
    readonly targetMobName?: string | null;
    readonly targetHandle?: string;
    readonly confinedSpace?: boolean;
    readonly filterInvisible?: boolean;
    readonly ignoreDanger?: boolean;
  }): CombatEvaluationContext {
    const nowMs = this.#deps.now();
    const bot = this.#deps.getAdaptedBot();
    const suppressed = this.isSuppressed(nowMs);
    const ownerCombat = this.#peekActiveOwnerCombat(nowMs);
    const recentAttackerRaw = this.#peekRecentHostileAttacker(nowMs);
    const recentAttacker: RecentAttackerSummary | null =
      recentAttackerRaw !== null
        ? {
            handle: recentAttackerRaw.handle,
            name: recentAttackerRaw.name,
            ageMs: recentAttackerRaw.ageMs,
            distance: recentAttackerRaw.distance,
          }
        : null;
    const ownerInfo = this.#deps.locateOwnerPlayer(options?.ownerName ?? ownerCombat?.ownerName);
    const ownerDistance =
      ownerInfo !== null ? Math.round(ownerInfo.distance * 100) / 100 : null;
    const ownerPosition = ownerInfo?.position ?? ownerCombat?.ownerPosition ?? null;
    const rawBot = this.#deps.getBotRaw();
    const rawEntities = rawBot?.entities ?? bot?.entities;
    const selfId = rawBot?.entity?.id;
    const selfPos = bot?.entity?.position ?? rawBot?.entity?.position;
    const ownerDy =
      ownerPosition !== null && selfPos && Number.isFinite(selfPos.y)
        ? Math.abs(ownerPosition.y - selfPos.y)
        : null;
    const ownerWithinRange =
      ownerDistance !== null &&
      ownerDistance <= OWNER_ASSIST_MAX_DISTANCE &&
      (ownerDy === null || ownerDy <= OWNER_ASSIST_MAX_DY);
    const ownerInCombat =
      !suppressed &&
      (options?.ownerCombatOverride ?? (ownerCombat !== null && ownerWithinRange));
    const maxEvalCap = this.#maxCombatEvalDistance();
    const bossEvalCap = Math.min(16, maxEvalCap);
    const autonomyAnchor = this.#deps.getAutonomyAnchor();
    const isTargetWithinRadius = (pos: BodyPosition, handle?: string): boolean => {
      const rawEnt =
        handle !== undefined && handle !== ''
          ? ownEntityLookup(rawEntities, handle)
          : null;
      const entPos = rawEnt?.position;
      const rawPos =
        entPos &&
        Number.isFinite(entPos.x) &&
        Number.isFinite(entPos.y) &&
        Number.isFinite(entPos.z)
          ? entPos
          : pos;
      return this.#deps.supervisor.checkWithinAutonomyRadius(rawPos, autonomyAnchor).ok;
    };
    const resolveValidHostileTarget = (
      handle: string | null | undefined,
      allowCreeperExplicit = false,
    ): { readonly handle: string; readonly dist: number; readonly isBoss: boolean } | null => {
      if (typeof handle !== 'string' || handle.trim() === '' || !selfPos) return null;
      const normHandle = handle.trim();
      const rawEnt = ownEntityLookup(rawEntities, normHandle);
      if (rawEnt === null) return null;
      if (selfId !== undefined && rawEnt.id === selfId) return null;
      const rawRecord = rawEnt as { readonly username?: unknown; readonly name?: unknown };
      if (typeof rawRecord.username === 'string' && rawRecord.username.trim() !== '') return null;
      const entPos = rawEnt.position;
      if (
        !entPos ||
        !Number.isFinite(entPos.x) ||
        !Number.isFinite(entPos.y) ||
        !Number.isFinite(entPos.z) ||
        !isTargetWithinRadius(entPos)
      ) {
        return null;
      }
      const cls = classifyMcEntity(rawEnt);
      const rawName = normalizeMcBlockName(typeof rawRecord.name === 'string' ? rawRecord.name : '');
      if (cls !== 'hostileMob' || (rawName === 'creeper' && !allowCreeperExplicit)) return null;
      const tDist = Math.hypot(
        entPos.x - selfPos.x,
        entPos.y - selfPos.y,
        entPos.z - selfPos.z,
      );
      if (!Number.isFinite(tDist)) return null;
      return { handle: normHandle, dist: tDist, isBoss: isBossThreatName(rawName) };
    };
    const explicitTargetRef =
      typeof options?.targetHandle === 'string' && options.targetHandle.trim() !== ''
        ? options.targetHandle.trim()
        : undefined;
    const validExplicitTarget = resolveValidHostileTarget(
      explicitTargetRef,
      options?.ignoreDanger === true,
    );
    const validOwnerTarget =
      ownerInCombat && ownerCombat?.targetHandle
        ? resolveValidHostileTarget(ownerCombat.targetHandle)
        : null;

    let autoMaxDist = 12;
    if (
      recentAttackerRaw !== null &&
      recentAttackerRaw.rawDistance > autoMaxDist
    ) {
      autoMaxDist = Math.ceil(recentAttackerRaw.rawDistance) + 2;
    }
    const activeOwnerDuel =
      ownerInCombat &&
      (ownerCombat?.reason === 'owner_hurt' || ownerCombat?.reason === 'owner_swing');
    if (activeOwnerDuel) {
      let ownerAssistDist =
        ownerDistance !== null ? Math.ceil(ownerDistance) + 4 : OWNER_ASSIST_MAX_DISTANCE;
      if (validOwnerTarget !== null) {
        ownerAssistDist = Math.max(ownerAssistDist, Math.ceil(validOwnerTarget.dist) + 2);
      } else if (validExplicitTarget !== null) {
        ownerAssistDist = Math.max(ownerAssistDist, Math.ceil(validExplicitTarget.dist) + 2);
      }
      autoMaxDist = Math.max(autoMaxDist, ownerAssistDist);
    }

    const expandedMaxDistance = Math.max(4, Math.min(maxEvalCap, autoMaxDist));
    const evalMaxDistance =
      options?.maxDistance !== undefined
        ? Math.max(4, Math.min(maxEvalCap, options.maxDistance))
        : expandedMaxDistance;

    const withinTargetCap = (
      target: { readonly handle: string; readonly dist: number; readonly isBoss: boolean } | null,
      distLimit: number,
    ): string | undefined => {
      if (target === null) return undefined;
      const effectiveCap = target.isBoss
        ? Math.min(maxEvalCap, Math.max(distLimit, 16))
        : distLimit;
      return target.dist <= effectiveCap ? target.handle : undefined;
    };
    const validExplicitHandle = withinTargetCap(validExplicitTarget, evalMaxDistance);
    const validOwnerHandle = withinTargetCap(validOwnerTarget, evalMaxDistance);
    const validRecentAttackerTarget =
      recentAttackerRaw !== null && recentAttackerRaw.handle !== null
        ? {
            handle: recentAttackerRaw.handle,
            dist: recentAttackerRaw.rawDistance,
            isBoss: recentAttackerRaw.isBoss,
          }
        : null;
    const validRecentAttackerHandle = withinTargetCap(validRecentAttackerTarget, evalMaxDistance);
    const preferredHandle =
      validExplicitHandle ??
      validOwnerHandle ??
      validRecentAttackerHandle ??
      undefined;
    const rejectBystanderFallback =
      explicitTargetRef !== undefined && preferredHandle === undefined;

    const exemptVisibilityHandles = new Set<string>();
    if (validExplicitHandle !== undefined) exemptVisibilityHandles.add(validExplicitHandle);
    if (validOwnerHandle !== undefined) exemptVisibilityHandles.add(validOwnerHandle);
    if (validRecentAttackerHandle !== undefined) exemptVisibilityHandles.add(validRecentAttackerHandle);
    if (recentAttackerRaw?.handle !== null && recentAttackerRaw?.handle !== undefined) {
      exemptVisibilityHandles.add(recentAttackerRaw.handle);
    }
    const visCheck = this.#deps.isEntityVisibleForPerception;
    const isHostileVisible =
      options?.filterInvisible === true && visCheck !== undefined
        ? (h: { readonly handle?: string; readonly position?: BodyPosition }) =>
            (h.handle !== undefined && exemptVisibilityHandles.has(h.handle)) ||
            visCheck(h.handle, h.position)
        : undefined;

    const readiness = assessBotCombatReadiness(bot, {
      maxDistance: evalMaxDistance,
      bossMaxDistance: bossEvalCap,
      ownerFightingNearby: ownerInCombat,
      ownerDistance,
      ownerPosition,
      targetName: options?.targetMobName ?? null,
      ...(options?.confinedSpace === true ? { confinedSpace: true } : {}),
      ...(options?.ignoreDanger === true ? { ignoreDanger: true } : {}),
      isTargetWithinRadius,
      ...(isHostileVisible !== undefined ? { isHostileVisible } : {}),
      ...(preferredHandle !== undefined ? { targetHandle: preferredHandle } : {}),
      ...(rejectBystanderFallback ? { rejectBystanderFallback: true } : {}),
    });

    const freshHit =
      this.#recentHostileAttack !== null &&
      this.#recentHostileAttack.atMs > this.#lastCombatAssistEndedAtMs;
    const inCooldown =
      options?.ownerCombatOverride !== true &&
      nowMs < this.#effectiveCooldownUntilMs(freshHit);
    let emptyOwnerDuel = false;
    if (
      options?.ownerCombatOverride !== true &&
      recentAttacker === null &&
      (ownerCombat?.reason === 'owner_hurt' || ownerCombat?.reason === 'owner_swing') &&
      readiness.recommendedTarget === null &&
      !hasActionableRetreatThreat(readiness)
    ) {
      if (options?.maxDistance === undefined || evalMaxDistance >= expandedMaxDistance) {
        emptyOwnerDuel = true;
      } else {
        const expandedExplicitHandle = withinTargetCap(validExplicitTarget, expandedMaxDistance);
        const expandedOwnerHandle = withinTargetCap(validOwnerTarget, expandedMaxDistance);
        const expandedPreferred = expandedExplicitHandle ?? expandedOwnerHandle;
        const expandedRejectBystander =
          explicitTargetRef !== undefined && expandedPreferred === undefined;
        const expandedReadiness = assessBotCombatReadiness(bot, {
          maxDistance: expandedMaxDistance,
          bossMaxDistance: bossEvalCap,
          ownerFightingNearby: ownerInCombat,
          ownerDistance,
          ownerPosition,
          targetName: options?.targetMobName ?? null,
          isTargetWithinRadius,
          ...(expandedPreferred !== undefined ? { targetHandle: expandedPreferred } : {}),
          ...(expandedRejectBystander ? { rejectBystanderFallback: true } : {}),
        });
        emptyOwnerDuel =
          expandedReadiness.recommendedTarget === null &&
          !hasActionableRetreatThreat(expandedReadiness);
      }
    }
    const shouldInterject =
      !suppressed && !inCooldown && (ownerInCombat || recentAttacker !== null) && !emptyOwnerDuel;
    return {
      readiness,
      ownerInCombat,
      ownerCombatReason: ownerInCombat ? (ownerCombat?.reason ?? 'override') : null,
      ownerDistance,
      ownerPosition,
      ownerName: ownerInfo?.name ?? ownerCombat?.ownerName ?? null,
      suppressed,
      recentAttacker,
      shouldInterject,
    };
  }

  #effectiveCooldownUntilMs(freshHit: boolean): number {
    if (freshHit) return Number.NEGATIVE_INFINITY;
    return Math.max(this.#combatAssistCooldownUntilMs, this.#coCombatBackoffUntilMs);
  }

  shouldTriggerCombatInterjection(): boolean {
    const nowMs = this.#deps.now();
    if (!this.#deps.isOperational() || this.isSuppressed(nowMs)) {
      return false;
    }
    const freshHit =
      this.#recentHostileAttack !== null &&
      this.#recentHostileAttack.atMs > this.#lastCombatAssistEndedAtMs;
    if (nowMs < this.#effectiveCooldownUntilMs(freshHit)) {
      return false;
    }
    this.refreshOwnerCrowding(nowMs, { triggerForagePreempt: false });
    return this.evaluateReadinessContext().shouldInterject;
  }

  runCombatAssistLoop(opts: {
    readonly getBot: () => McBotLike;
    readonly checkAllowed: () => { readonly ok: true } | { readonly ok: false; readonly reason: string };
    readonly makePrimCtx: (budgetMs: number, callSignal?: AbortSignal) => PrimitiveContext;
    readonly callSignal?: AbortSignal;
    readonly tokenSignal?: AbortSignal;
    readonly maxDurationMs: number;
    readonly ownerName?: string;
    readonly onEngageStart?: () => void;
    readonly withinActiveBehavior?: boolean;
  }): Promise<SandboxJson> {
    if (this.#activeLoopPromise !== null) {
      return Promise.resolve({
        ok: true,
        outcome: 'noop',
        reason: 'already_active',
        attacksIssued: 0,
        retreats: 0,
      });
    }

    this.#combatAssistStopRequested = false;
    const loopAbort = new AbortController();
    const loopEntry = {
      seq: ++this.#activeLoopSeq,
      active: true,
      abortController: loopAbort,
    };
    this.#activeLoopToken = loopEntry;
    const onExternalAbort = (): void => {
      loopEntry.active = false;
      loopAbort.abort();
    };
    opts.callSignal?.addEventListener('abort', onExternalAbort, { once: true });
    opts.tokenSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const isCancelled = (): { readonly cancelled: false } | { readonly cancelled: true; readonly reason: string } => {
      const base = opts.checkAllowed();
      if (!base.ok) return { cancelled: true, reason: base.reason };
      if (this.#combatAssistStopRequested || this.isSuppressed(this.#deps.now())) {
        return { cancelled: true, reason: 'player_stop_combat' };
      }
      if (!loopEntry.active || loopAbort.signal.aborted) {
        const abortMsg =
          loopAbort.signal.reason instanceof Error ? loopAbort.signal.reason.message : '';
        return {
          cancelled: true,
          reason: EXTERNAL_INTERRUPT_REASONS.has(abortMsg) ? abortMsg : 'interrupted',
        };
      }
      return { cancelled: false };
    };

    const loopPromise = (async (): Promise<SandboxJson> => {
      let combatLease: ArbiterLease | null = null;
      let scopedBot: McBotLike | null = null;
      let startNow = this.#deps.now();
      let triggeredByOwnerOnly = false;
      let startedCombatOrRetreat = false;
      let attacksIssued = 0;
      let shieldBlocks = 0;
      let retreats = 0;
      let abortReason: string | null = null;
      let lockAbortKind: 'timeout' | 'interrupted' | null = null;
      let sawInvalidatedTarget = false;
      let initialOwnerName: string | null = null;

      try {
        const initCheck = isCancelled();
        if (initCheck.cancelled) {
          return { ok: false, outcome: 'interrupted', reason: initCheck.reason };
        }

        startNow = this.#deps.now();
        const freshHit =
          this.#recentHostileAttack !== null &&
          this.#recentHostileAttack.atMs > this.#lastCombatAssistEndedAtMs;
        if (startNow < this.#effectiveCooldownUntilMs(freshHit)) {
          return { ok: true, outcome: 'noop', reason: 'cooldown', attacksIssued: 0, retreats: 0 };
        }

        this.refreshOwnerCrowding(startNow, { triggerForagePreempt: false });
        const initial = this.evaluateReadinessContext({
          ...(opts.ownerName !== undefined ? { ownerName: opts.ownerName } : {}),
        });
        if (!initial.shouldInterject) {
          return { ok: true, outcome: 'noop', reason: 'no_combat_trigger', attacksIssued: 0, retreats: 0 };
        }
        const initialRetreatThreat = hasActionableRetreatThreat(initial.readiness);
        const initialHasTarget =
          initial.readiness.action !== 'retreat' &&
          !initial.readiness.creeperWithinRedline &&
          initial.readiness.recommendedTarget !== null &&
          initial.readiness.recommendedTarget.handle !== null;
        if (!initialRetreatThreat && !initialHasTarget) {
          initialOwnerName = initial.ownerName;
          triggeredByOwnerOnly = initial.recentAttacker === null && initial.ownerInCombat;
          startedCombatOrRetreat = true;
          abortReason = 'threat_cleared';
          return {
            ok: true,
            outcome: 'noop',
            reason: 'no_threat_in_range',
            attacksIssued: 0,
            shieldBlocks: 0,
            retreats: 0,
          };
        }

        const arbiter = this.#deps.arbiter;
        if (arbiter !== undefined && opts.withinActiveBehavior !== true) {
          const leaseRes = await arbiter.acquire({
            ownerId: `combat:${this.#deps.entityId}:${loopEntry.seq}`,
            layer: 'combat',
            priority: 75,
            resources: ['movement', 'hands'],
            preemptive: true,
            reason: 'combat_assist',
            onSuspend: (_byOwnerId, byLayer) => {
              loopEntry.active = false;
              loopAbort.abort(
                new Error(byLayer === 'reflex' || byLayer === 'escape' ? 'reflex-active' : 'interrupted'),
              );
            },
          });
          if (!leaseRes.granted) {
            return {
              ok: false,
              outcome: 'interrupted',
              reason:
                leaseRes.blockedBy?.layer === 'reflex' || leaseRes.blockedBy?.layer === 'escape'
                  ? 'reflex-active'
                  : 'interrupted',
            };
          }
          combatLease = leaseRes.lease;
          const postLeaseCheck = isCancelled();
          if (postLeaseCheck.cancelled) {
            return { ok: false, outcome: 'interrupted', reason: postLeaseCheck.reason };
          }
        }

        try {
          scopedBot = opts.getBot();
        } catch (err) {
          return {
            ok: false,
            outcome: 'interrupted',
            reason: err instanceof Error ? err.message : String(err),
          };
        }

        const bot = scopedBot;
        initialOwnerName = initial.ownerName;
        triggeredByOwnerOnly = initial.recentAttacker === null && initial.ownerInCombat;
        startedCombatOrRetreat = true;
        opts.onEngageStart?.();

        const assistStartHp = this.#deps.getSelfHealth?.() ?? initial.readiness.hp;
        const baselineTimeline: string[] = [
          `起手(默认自卫): 动作=${initial.readiness.action}, 护主=${triggeredByOwnerOnly ? '是' : '否'}, HP=${assistStartHp.toFixed(1)}`,
        ];
        const fallbackTrialContext: Readonly<Record<string, unknown>> = {
          triggerKind: triggeredByOwnerOnly ? 'owner_combat' : 'self_defense',
          triggeredByOwner: triggeredByOwnerOnly,
          action: initial.readiness.action,
          hasShield: initial.readiness.hasShield,
        };
        let baselineTrialMeta: {
          readonly expId: string;
          readonly context: Readonly<Record<string, unknown>>;
        } | null = null;
        let tacticFallbackStartHp: number | null = null;
        let fallbackFromCustomTimeout = false;
        let defaultLoopRanAnyIter = false;
        const emitBaselineAssistTrial = (
          outcome: 'success' | 'partial' | 'failure' | 'died' | 'timeout',
        ): void => {
          if (!this.#deps.recordCombatAssistTrial) return;
          const refStartHp = tacticFallbackStartHp ?? assistStartHp;
          const endHp = this.#deps.getSelfHealth?.() ?? refStartHp;
          const damageTaken = Math.max(0, refStartHp - endHp);
          const hpDelta = endHp - refStartHp;
          const durationMs = Math.max(0, this.#deps.now() - startNow);
          const meta = baselineTrialMeta ?? {
            expId: 'baseline_assist_default',
            context: fallbackTrialContext,
          };
          baselineTimeline.push(
            `收尾(${outcome}): atk=${attacksIssued}, blk=${shieldBlocks}, ret=${retreats}, dmg=${damageTaken.toFixed(1)}, reason=${abortReason ?? 'none'}`,
          );
          void Promise.resolve(
            this.#deps.recordCombatAssistTrial({
              expId: meta.expId,
              context: meta.context,
              outcome,
              damageTaken,
              hpDelta,
              durationMs,
              attacksIssued,
              shieldBlocks,
              retreats,
              triggeredByOwner: triggeredByOwnerOnly,
              timelineText: baselineTimeline.join(' | '),
            }),
          ).catch(() => {});
        };

        const runStepBackTowardSafety = async (
          awayFrom: BodyPosition | null,
          curCtx: CombatEvaluationContext,
        ): Promise<void> => {
          if (isCancelled().cancelled) return;
          const selfPos = this.#deps.selfPosition();
          const r = curCtx.readiness;
          const rangedRetreat =
            r.recommendedTarget?.isRanged === true ||
            (curCtx.recentAttacker !== null && isRangedHostile(curCtx.recentAttacker.name));
          const aimHandle = curCtx.recentAttacker?.handle ?? r.recommendedTarget?.handle ?? null;
          let targetAway =
            awayFrom ??
            r.nearestCreeperPosition ??
            r.nearestThreatPosition ??
            r.recommendedTarget?.position ??
            null;
          if (targetAway === null && selfPos !== null && curCtx.ownerPosition !== null) {
            // 退向主人一侧：stepBack 的 direction 为背离目标坐标，故构造与主人相反方向的点
            targetAway = {
              x: selfPos.x * 2 - curCtx.ownerPosition.x,
              y: selfPos.y,
              z: selfPos.z * 2 - curCtx.ownerPosition.z,
            };
          }
          await this.#deps.executeGuardedStepBack({
            bot,
            awayFrom: targetAway,
            distance: rangedRetreat ? 4.5 : 3.0,
            makePrimCtx: opts.makePrimCtx,
            callSignal: loopAbort.signal,
            stopOnBlock: false,
          });
          // 近距苦力怕红线内禁止原地举盾停顿，须立刻撤步拉开引爆距离
          if (
            r.hasShield &&
            !r.creeperWithinRedline &&
            !isCancelled().cancelled &&
            !this.#deps.isWatchdogRecovering()
          ) {
            try {
              await this.#deps.withHandAction(
                async (holdSignal) => {
                  const linked = linkAbortSignals(loopAbort.signal, holdSignal);
                  try {
                    return await defendWithShield(bot)(
                      {
                        holdMs: rangedRetreat ? 500 : 420,
                        autoEquip: true,
                        ...(aimHandle !== null ? { handle: aimHandle } : {}),
                        ...(targetAway !== null
                          ? { aimPosition: { x: targetAway.x, y: targetAway.y, z: targetAway.z } }
                          : {}),
                      },
                      opts.makePrimCtx(1800, linked.signal),
                    );
                  } finally {
                    linked.dispose();
                  }
                },
                { label: 'combat:shield_retreat', timeoutMs: 2_500, signal: loopAbort.signal },
              );
            } catch {
              // 撤步举盾阶段锁异常不覆盖已有撤退收尾判定
            }
          }
        };

        const deadline = startNow + Math.max(500, Math.min(10_000, opts.maxDurationMs));

        // 优先查询伙伴为 `combat_assist` 配置的自定义反击路由（含红线场景自主应对）；未命中或异常回退再走默认退避/循环
        if (this.#deps.runCombatAssistTactic && !isCancelled().cancelled) {
          const tacticBudget = Math.max(500, deadline - this.#deps.now());
          const tacticRes = await this.#deps.runCombatAssistTactic({
            maxDurationMs: tacticBudget,
            ...(opts.ownerName !== undefined ? { ownerName: opts.ownerName } : {}),
            triggeredByOwner: triggeredByOwnerOnly,
            initialTargetHandle: initial.readiness.recommendedTarget?.handle ?? null,
            signal: loopAbort.signal,
          });
          if (tacticRes.handled) {
            attacksIssued = tacticRes.result.attacksIssued;
            shieldBlocks = tacticRes.result.shieldBlocks;
            retreats = tacticRes.result.retreats;
            if (tacticRes.result.outcome === 'interrupted') {
              abortReason = tacticRes.result.reason ?? 'interrupted';
              lockAbortKind = 'interrupted';
            } else if (tacticRes.result.outcome === 'timeout') {
              abortReason = tacticRes.result.reason ?? 'bounded_timeout';
              lockAbortKind = 'timeout';
            } else if (tacticRes.result.reason) {
              abortReason = tacticRes.result.reason;
            }
            return tacticRes.result as unknown as SandboxJson;
          }
          baselineTrialMeta = {
            expId: tacticRes.baselineExpId,
            context: tacticRes.context,
          };
          if (tacticRes.fallbackFromCrash) {
            tacticFallbackStartHp = this.#deps.getSelfHealth?.() ?? assistStartHp;
            fallbackFromCustomTimeout = tacticRes.fallbackReason === 'timeout';
            if (tacticRes.fallbackReason === 'timeout' || this.#deps.now() >= deadline) {
              abortReason = 'bounded_timeout';
              lockAbortKind = 'timeout';
              return {
                ok: false,
                outcome: 'timeout',
                reason: 'bounded_timeout',
                attacksIssued: 0,
                shieldBlocks: 0,
                retreats: 0,
              };
            }
            baselineTimeline.push('自定义自卫脚本异常->回退默认自卫');
          }
        }

        if (initial.readiness.action === 'retreat') {
          const retreatTarget =
            initial.readiness.nearestCreeperPosition ??
            initial.readiness.nearestThreatPosition ??
            initial.readiness.recommendedTarget?.position ??
            null;
          await runStepBackTowardSafety(retreatTarget, initial);
          const postChk = isCancelled();
          if (postChk.cancelled) {
            abortReason = postChk.reason;
            return {
              ok: false,
              outcome: 'interrupted',
              reason: abortReason,
              attacksIssued: 0,
              retreats: 0,
            };
          }
          retreats = 1;
          abortReason = initial.readiness.hardRedline ?? 'readiness_retreat';
          baselineTimeline.push(`初始红线退避(${abortReason})`);
          const endRetHp = this.#deps.getSelfHealth?.() ?? assistStartHp;
          emitBaselineAssistTrial(endRetHp <= 0 ? 'died' : 'success');
          return {
            ok: true,
            outcome: 'retreat',
            reason: abortReason,
            attacksIssued: 0,
            retreats: 1,
          };
        }

        let equippedGear = false;
        const checkLoopStop = (): boolean => {
          const cancelChk = isCancelled();
          if (cancelChk.cancelled) {
            abortReason = cancelChk.reason;
            return true;
          }
          if (this.#deps.now() >= deadline) {
            abortReason = 'bounded_timeout';
            lockAbortKind = 'timeout';
            return true;
          }
          return false;
        };

        for (let iter = 0; iter < 12; iter += 1) {
          if (checkLoopStop()) break;
          defaultLoopRanAnyIter = true;

          const cur = this.evaluateReadinessContext({
            ...(opts.ownerName !== undefined ? { ownerName: opts.ownerName } : {}),
          });
          if (cur.suppressed) {
            abortReason = 'player_stop_combat';
            break;
          }
          const ownerActive = this.#peekActiveOwnerCombat(this.#deps.now()) !== null && cur.ownerInCombat;
          const attackerActive = cur.recentAttacker !== null;
          if (!attackerActive && this.#recentHostileAttack !== null) {
            this.#recentHostileAttack = null;
          }
          if (!ownerActive && !attackerActive) {
            abortReason = 'threat_cleared';
            break;
          }
          if (cur.readiness.action === 'retreat' || cur.readiness.creeperWithinRedline) {
            if (!hasActionableRetreatThreat(cur.readiness)) {
              abortReason = 'threat_cleared';
              break;
            }
            const retreatPos =
              cur.readiness.nearestCreeperPosition ??
              cur.readiness.nearestThreatPosition ??
              cur.readiness.recommendedTarget?.position ??
              null;
            await runStepBackTowardSafety(retreatPos, cur);
            const postRetreatChk = isCancelled();
            if (postRetreatChk.cancelled) {
              abortReason = postRetreatChk.reason;
              break;
            }
            retreats += 1;
            abortReason = cur.readiness.hardRedline ?? 'readiness_retreat';
            break;
          }
          const minHp = cur.readiness.action === 'skirmish_assist' ? 8 : 6;
          if (cur.readiness.hp <= minHp) {
            const retreatPos =
              cur.readiness.nearestCreeperPosition ??
              cur.readiness.nearestThreatPosition ??
              cur.readiness.recommendedTarget?.position ??
              null;
            await runStepBackTowardSafety(retreatPos, cur);
            const postRetreatChk = isCancelled();
            if (postRetreatChk.cancelled) {
              abortReason = postRetreatChk.reason;
              break;
            }
            retreats += 1;
            abortReason = 'low_hp';
            break;
          }

          const target = cur.readiness.recommendedTarget;
          if (target === null || target.handle === null) {
            abortReason = 'threat_cleared';
            break;
          }

          const runLockedCombatPrimitive = async <T>(
            stepLabel: string,
            timeoutMs: number,
            work: (stepSignal: AbortSignal | undefined) => Promise<T>,
          ): Promise<
            | { readonly ok: true; readonly value: T }
            | { readonly ok: false; readonly lockErr: HandActionLockError | null }
          > => {
            try {
              const value = await this.#deps.withHandAction(
                async (holdSignal) => {
                  const linked = linkAbortSignals(loopAbort.signal, holdSignal);
                  try {
                    return await work(linked.signal);
                  } finally {
                    linked.dispose();
                  }
                },
                { label: stepLabel, timeoutMs, signal: loopAbort.signal },
              );
              return { ok: true, value };
            } catch (err) {
              if (err instanceof HandActionLockError) {
                return { ok: false, lockErr: err };
              }
              return { ok: false, lockErr: null };
            }
          };

          if (!equippedGear) {
            equippedGear = true;
            let equipLockAbort: HandActionLockError | null = null;
            if (cur.readiness.hasShield && !cur.readiness.shieldEquipped && !isCancelled().cancelled) {
              const eqShieldRes = await runLockedCombatPrimitive('combat:equip_shield', 3_000, (sig) =>
                equipItem(bot)(
                  { itemName: 'shield', destination: 'off-hand' },
                  opts.makePrimCtx(2500, sig),
                ),
              );
              if (!eqShieldRes.ok && eqShieldRes.lockErr !== null) {
                equipLockAbort = eqShieldRes.lockErr;
              }
            }
            const invItems =
              typeof bot.inventory?.items === 'function' ? bot.inventory.items() : undefined;
            const preferredMeleeWeapon =
              selectBestMeleeWeapon(bot.heldItem?.name, invItems).bestWeapon ??
              cur.readiness.bestWeapon;
            if (
              equipLockAbort === null &&
              preferredMeleeWeapon !== null &&
              normalizeMcBlockName(bot.heldItem?.name) !== preferredMeleeWeapon &&
              !isCancelled().cancelled
            ) {
              const eqWeaponRes = await runLockedCombatPrimitive('combat:equip_weapon', 3_000, (sig) =>
                equipItem(bot)(
                  { itemName: preferredMeleeWeapon, destination: 'hand' },
                  opts.makePrimCtx(2500, sig),
                ),
              );
              if (!eqWeaponRes.ok && eqWeaponRes.lockErr !== null) {
                equipLockAbort = eqWeaponRes.lockErr;
              }
            }
            if (equipLockAbort !== null) {
              const cancelChk = isCancelled();
              if (cancelChk.cancelled) {
                abortReason = cancelChk.reason;
              } else {
                abortReason = equipLockAbort.reason;
                lockAbortKind = equipLockAbort.kind;
              }
              break;
            }
            if (checkLoopStop()) break;
          }

          if (target.distance > 3.2) {
            const remainingMs = deadline - this.#deps.now();
            if (remainingMs < 350) {
              abortReason = 'bounded_timeout';
              break;
            }
            const followTimeout = Math.max(350, Math.min(2200, remainingMs));
            const anchor = this.#deps.getAutonomyAnchor();
            const liveRawEnt =
              target.handle !== null
                ? ownEntityLookup(this.#deps.getBotRaw()?.entities ?? bot.entities, target.handle)
                : null;
            const liveRawPos = liveRawEnt?.position;
            const followGuardPos =
              liveRawPos &&
              Number.isFinite(liveRawPos.x) &&
              Number.isFinite(liveRawPos.y) &&
              Number.isFinite(liveRawPos.z)
                ? { x: liveRawPos.x, y: liveRawPos.y, z: liveRawPos.z }
                : target.position;
            if (followGuardPos !== null) {
              const radiusBlocked = this.#deps.guardRadiusOrBlock('follow', followGuardPos);
              if (radiusBlocked !== null) {
                abortReason = 'out_of_autonomy_radius';
                break;
              }
            }
            const followCtx: PrimitiveContext & MoveContext = {
              ...opts.makePrimCtx(followTimeout, loopAbort.signal),
              isRecovering: () => this.#deps.isWatchdogRecovering(),
              getRecoveryEpoch: () => this.#deps.getWatchdogRecoveryEpoch(),
              checkAlive: () => {
                const c = isCancelled();
                if (c.cancelled) return { ok: false, reason: c.reason };
                const liveTarget = this.#deps.resolveEntityByHandleOrName(target.handle!);
                if (liveTarget !== null) {
                  const guard = this.#deps.supervisor.checkWithinAutonomyRadius(liveTarget.position, anchor);
                  if (!guard.ok) return { ok: false, reason: guard.reason };
                }
                return { ok: true };
              },
            };
            const followRes = await this.#deps
              .trackMoveOp(() =>
                followEntity(bot, (ref) => this.#deps.resolveEntityByHandleOrName(ref))(
                  { target: target.handle!, distance: 2.3, timeoutMs: followTimeout },
                  followCtx,
                ),
              )
              .catch(() => null);
            if (checkLoopStop()) break;
            if (followRes !== null && followRes.outcome !== 'success') {
              if (followRes.reason === 'out_of_autonomy_radius') {
                abortReason = 'out_of_autonomy_radius';
                break;
              }
              if (followRes.outcome === 'interrupted' || followRes.reason === 'halt') {
                abortReason = followRes.reason ?? 'interrupted';
                break;
              }
              if (followRes.outcome === 'invalidated') {
                sawInvalidatedTarget = true;
                if (this.#deps.resolveEntityByHandleOrName(target.handle!) === null) {
                  abortReason = 'threat_cleared';
                  break;
                }
                continue;
              }
            }
          }

          const handleLockedStep = (
            locked: { readonly ok: true; readonly value: PrimitiveResult } | { readonly ok: false; readonly lockErr: HandActionLockError | null },
          ): { readonly res: PrimitiveResult | null; readonly shouldBreak: boolean } => {
            if (locked.ok) return { res: locked.value, shouldBreak: false };
            if (locked.lockErr !== null) {
              const cancelChk = isCancelled();
              if (cancelChk.cancelled) {
                abortReason = cancelChk.reason;
              } else {
                abortReason = locked.lockErr.reason;
                lockAbortKind = locked.lockErr.kind;
              }
              return { res: null, shouldBreak: true };
            }
            return { res: null, shouldBreak: false };
          };

          if (
            target.isRanged &&
            cur.readiness.hasShield &&
            target.distance > 2.8 &&
            !this.#deps.isWatchdogRecovering()
          ) {
            const blkLocked = handleLockedStep(
              await runLockedCombatPrimitive('combat:shield_ranged', 2_000, (sig) =>
                defendWithShield(bot)(
                  { holdMs: 280, handle: target.handle!, autoEquip: true },
                  opts.makePrimCtx(1400, sig),
                ),
              ),
            );
            if (blkLocked.shouldBreak) break;
            const blk = blkLocked.res;
            if (blk && blk.outcome === 'success') {
              shieldBlocks += 1;
              baselineTimeline.push(`举盾格挡远程(${target.name})`);
              this.#deps.supervisor.noteProgress(this.#deps.selfPosition());
            } else if (blk && (blk.outcome === 'interrupted' || blk.reason === 'halt')) {
              if (!checkLoopStop()) {
                abortReason = blk.reason ?? 'interrupted';
              }
              break;
            } else if (blk && blk.outcome === 'invalidated') {
              if (checkLoopStop()) {
                break;
              }
              sawInvalidatedTarget = true;
              continue;
            }
            if (checkLoopStop()) break;
          }

          const anchor = this.#deps.getAutonomyAnchor();
          const atkLocked = handleLockedStep(
            await runLockedCombatPrimitive('combat:attack', 2_800, (sig) =>
              attackHostileEntity(bot, {
                checkWithinRadius: (pos) => this.#deps.supervisor.checkWithinAutonomyRadius(pos, anchor),
              })(
                { handle: target.handle!, minHp },
                opts.makePrimCtx(2200, sig),
              ),
            ),
          );
          if (atkLocked.shouldBreak) break;
          const atkRes: PrimitiveResult | null = atkLocked.res;

          if (atkRes !== null && atkRes.outcome === 'success') {
            attacksIssued += 1;
            baselineTimeline.push(`反击命中(${target.name})`);
            this.#deps.supervisor.noteProgress(this.#deps.selfPosition());
            const atkOut = atkRes.output;
            const hitTargetName =
              atkOut !== null &&
              typeof atkOut === 'object' &&
              !Array.isArray(atkOut) &&
              typeof (atkOut as Record<string, unknown>)['targetName'] === 'string'
                ? ((atkOut as Record<string, unknown>)['targetName'] as string)
                : target.name;
            const hitLabel =
              clampMcCodepoints(formatMcReadableName(hitTargetName, 'entity'), 24) || '敌怪';
            this.#deps.emitActionRecord({
              activityName: this.#deps.getActiveActivityName(),
              kind: 'safety',
              collapseKey: `mc:combat:${hitTargetName}`,
              summary: `自卫/护主迎击敌对生物 ${hitLabel}`,
              count: 1,
              outcome: 'completed',
              salience: 'normal',
            });
            if (
              cur.readiness.hasShield &&
              (cur.readiness.action === 'skirmish_assist' || target.isRanged) &&
              !isCancelled().cancelled &&
              !this.#deps.isWatchdogRecovering() &&
              this.#deps.now() + 300 < deadline
            ) {
              const postBlkLocked = handleLockedStep(
                await runLockedCombatPrimitive('combat:shield_post', 1_800, (sig) =>
                  defendWithShield(bot)(
                    { holdMs: 240, handle: target.handle!, autoEquip: true },
                    opts.makePrimCtx(1200, sig),
                  ),
                ),
              );
              if (postBlkLocked.shouldBreak) break;
              const postBlk = postBlkLocked.res;
              if (postBlk && postBlk.outcome === 'success') {
                shieldBlocks += 1;
              } else if (postBlk && (postBlk.outcome === 'interrupted' || postBlk.reason === 'halt')) {
                if (!checkLoopStop()) {
                  abortReason = postBlk.reason ?? 'interrupted';
                }
                break;
              } else if (postBlk && postBlk.outcome === 'invalidated') {
                if (checkLoopStop()) {
                  break;
                }
                sawInvalidatedTarget = true;
                continue;
              }
            }
          } else if (
            atkRes !== null &&
            (atkRes.outcome === 'interrupted' || atkRes.reason === 'halt')
          ) {
            if (!checkLoopStop()) {
              abortReason = atkRes.reason ?? 'interrupted';
            }
            break;
          } else if (atkRes !== null && atkRes.reason === 'out_of_autonomy_radius') {
            abortReason = 'out_of_autonomy_radius';
            break;
          } else if (atkRes !== null && atkRes.outcome === 'invalidated') {
            if (checkLoopStop()) {
              break;
            }
            sawInvalidatedTarget = true;
            continue;
          }

          if (checkLoopStop()) break;
          const sleepMs = Math.min(240, Math.max(20, deadline - this.#deps.now()));
          await waitAbortable(sleepMs, loopAbort.signal, opts.callSignal, opts.tokenSignal);
          if (checkLoopStop()) break;
        }
        if (abortReason === null) {
          checkLoopStop();
        }
        if (abortReason === null) {
          const postLoop = this.evaluateReadinessContext({
            ...(opts.ownerName !== undefined ? { ownerName: opts.ownerName } : {}),
          });
          if (postLoop.suppressed) {
            abortReason = 'player_stop_combat';
          } else {
            const ownerActive =
              this.#peekActiveOwnerCombat(this.#deps.now()) !== null && postLoop.ownerInCombat;
            const attackerActive = postLoop.recentAttacker !== null;
            abortReason =
              (!ownerActive && !attackerActive) || postLoop.readiness.recommendedTarget === null
                ? 'threat_cleared'
                : 'bounded_iterations';
          }
        }

        if (
          lockAbortKind === null &&
          (abortReason === 'threat_cleared' || abortReason === 'out_of_autonomy_radius') &&
          attacksIssued === 0 &&
          retreats === 0
        ) {
          return {
            ok: true,
            outcome: 'noop',
            reason: abortReason === 'out_of_autonomy_radius' ? 'out_of_autonomy_radius' : 'no_threat_in_range',
            attacksIssued: 0,
            shieldBlocks,
            retreats: 0,
          };
        }

        const interruptedAbort =
          lockAbortKind === 'interrupted' ||
          (abortReason !== null && EXTERNAL_INTERRUPT_REASONS.has(abortReason));
        if (lockAbortKind === 'timeout' && attacksIssued === 0 && retreats === 0) {
          if (!(fallbackFromCustomTimeout && !defaultLoopRanAnyIter)) {
            emitBaselineAssistTrial('timeout');
          }
          return {
            ok: false,
            outcome: 'timeout',
            attacksIssued: 0,
            shieldBlocks,
            retreats: 0,
            ...(abortReason !== null ? { reason: abortReason } : {}),
          };
        }
        const finalHp = this.#deps.getSelfHealth?.() ?? assistStartHp;
        if (!interruptedAbort || attacksIssued > 0 || retreats > 0 || finalHp <= 0) {
          const outcomeForTrial =
            finalHp <= 0
              ? 'died'
              : lockAbortKind === 'timeout'
                ? 'timeout'
                : interruptedAbort
                  ? 'failure'
                  : attacksIssued > 0 || retreats > 0
                    ? 'success'
                    : 'partial';
          emitBaselineAssistTrial(outcomeForTrial);
        }
        return {
          ok: !interruptedAbort,
          outcome: interruptedAbort
            ? 'interrupted'
            : retreats > 0 && attacksIssued === 0
              ? 'retreat'
              : 'engaged',
          attacksIssued,
          shieldBlocks,
          retreats,
          ...(abortReason !== null ? { reason: abortReason } : {}),
        };
      } finally {
        opts.callSignal?.removeEventListener('abort', onExternalAbort);
        opts.tokenSignal?.removeEventListener('abort', onExternalAbort);
        const stillOwnsCleanStop =
          scopedBot !== null &&
          loopEntry.active &&
          this.#activeLoopToken === loopEntry &&
          !this.#deps.isReflexActive() &&
          this.#deps.isOperational();
        loopEntry.active = false;
        if (this.#activeLoopToken === loopEntry) {
          this.#activeLoopToken = null;
        }
        if (stillOwnsCleanStop && scopedBot !== null) {
          this.#deps.stopBotMovement(scopedBot);
          this.#deps.safeDeactivateItem(scopedBot);
        }
        if (combatLease !== null) {
          await combatLease.release().catch(() => {});
        }
        if (startedCombatOrRetreat) {
          if (this.#recentHostileAttack !== null && this.#recentHostileAttack.atMs <= startNow) {
            this.#recentHostileAttack = null;
          }
          const endNow = this.#deps.now();
          const isExternalInterrupt =
            lockAbortKind === 'interrupted' ||
            (abortReason !== null && EXTERNAL_INTERRUPT_REASONS.has(abortReason));
          this.#lastCombatAssistEndedAtMs = endNow;
          this.#combatAssistCooldownUntilMs = endNow + COMBAT_COOLDOWN_MS;
          if (lockAbortKind === null && abortReason === 'threat_cleared' && (attacksIssued > 0 || retreats > 0)) {
            this.#ownerCombatState = null;
            this.#coCombatBurstCount = 0;
            this.#coCombatBackoffUntilMs = Number.NEGATIVE_INFINITY;
          } else if (
            lockAbortKind === null &&
            abortReason === 'threat_cleared' &&
            attacksIssued === 0 &&
            retreats === 0
          ) {
            const activeOwnerCombat = this.#peekActiveOwnerCombat(endNow);
            const ownerInfoNow = this.#deps.locateOwnerPlayer(
              opts.ownerName ?? activeOwnerCombat?.ownerName ?? initialOwnerName ?? undefined,
            );
            const ownerCrowdedClose =
              ownerInfoNow !== null &&
              this.#findHostilesNearPos(ownerInfoNow.position, 6.0).filter((h) => !h.isCreeper).length >= 2;
            if (sawInvalidatedTarget && !ownerCrowdedClose) {
              this.#ownerCombatState = null;
              this.#coCombatBurstCount = 0;
              this.#coCombatBackoffUntilMs = Number.NEGATIVE_INFINITY;
            } else if (triggeredByOwnerOnly || activeOwnerCombat !== null) {
              this.#coCombatBurstCount = 0;
              this.#coCombatBackoffUntilMs = endNow + COCOMBAT_EXTENDED_BACKOFF_MS;
            }
          } else if (triggeredByOwnerOnly) {
            if (attacksIssued === 0 && retreats === 0) {
              if (!isExternalInterrupt && lockAbortKind !== 'timeout') {
                this.#coCombatBurstCount = 0;
                this.#coCombatBackoffUntilMs = endNow + COCOMBAT_EXTENDED_BACKOFF_MS;
              }
            } else if (!isExternalInterrupt) {
              this.#coCombatBurstCount += 1;
              if (this.#coCombatBurstCount >= MAX_CONSECUTIVE_COCOMBAT_EPISODES) {
                this.#coCombatBurstCount = 0;
                this.#coCombatBackoffUntilMs = endNow + COCOMBAT_EXTENDED_BACKOFF_MS;
              }
            }
          } else {
            this.#coCombatBurstCount = 0;
          }
        }
      }
    })();

    this.#activeLoopPromise = loopPromise;
    return loopPromise.finally(() => {
      if (this.#activeLoopPromise === loopPromise) {
        this.#activeLoopPromise = null;
      }
    });
  }

  async maybePreemptForageForCombat(): Promise<void> {
    await this.maybePreemptForCombat('owner_combat');
  }

  async maybePreemptForCombat(trigger: 'self_hit' | 'owner_combat' = 'owner_combat'): Promise<void> {
    if (
      this.#forageCombatPreempting ||
      this.#activePreemptTaskSeq !== null ||
      this.#runtimeCombatPromise !== null ||
      this.#activeLoopPromise !== null ||
      !this.#canPreemptForCombat(trigger) ||
      !this.shouldTriggerCombatInterjection()
    ) {
      return;
    }
    if (trigger === 'self_hit' && !this.isReadyForSelfDefensePreempt()) {
      return;
    }
    this.#forageCombatPreempting = true;
    const myTaskSeq = ++this.#preemptTaskCounter;
    this.#activePreemptTaskSeq = myTaskSeq;
    const startCancelSeq = this.#cancelPreemptSeq;
    let launchedCombat: Promise<void> | null = null;
    let suspendedGen: number | null = null;

    try {
      await this.#deps.enqueueBehaviorOp(async () => {
        if (
          this.#activePreemptTaskSeq !== myTaskSeq ||
          this.#cancelPreemptSeq !== startCancelSeq ||
          !this.#deps.isOperational() ||
          this.#deps.isReflexActive() ||
          !this.#canPreemptForCombat(trigger) ||
          this.#activeLoopPromise !== null ||
          !this.shouldTriggerCombatInterjection()
        ) {
          return;
        }
        if (trigger === 'self_hit' && !this.isReadyForSelfDefensePreempt()) {
          return;
        }
        const nextToken: CombatRunToken = {
          seq: ++this.#runtimeCombatSeq,
          active: true,
          abortController: new AbortController(),
        };
        // 在挂起原模式/任务前清零旧取消标记：避免后续 await 窗口中仅玩家喊停（suppressByPlayer）触发早期返回后误锁死恢复
        this.#suppressResumeAfterCancel = false;
        const suspended = await this.#suspendForCombat(nextToken, trigger);
        if (!suspended.ok) {
          nextToken.active = false;
          return;
        }
        suspendedGen = suspended.expectedGen;
        if (
          this.#activePreemptTaskSeq !== myTaskSeq ||
          this.#cancelPreemptSeq !== startCancelSeq ||
          !nextToken.active ||
          !this.#deps.isOperational() ||
          this.#deps.isReflexActive()
        ) {
          nextToken.active = false;
          return;
        }
        this.#runtimeCombatToken = nextToken;
        this.#deps.publishStateNow(true);
        // 在锁内同步登记 #runtimeCombatPromise，消除释放队列后与并发 setIdle/stopBehavior 之间的微任务空窗
        launchedCombat = this.launchRuntimeCombatAndResume(suspendedGen, nextToken);
      });
    } catch (err) {
      if (this.#activePreemptTaskSeq === myTaskSeq) {
        this.#activePreemptTaskSeq = null;
        this.#forageCombatPreempting = false;
      }
      this.#deps.reportIsolatedError(err, 'combat:preempt');
      return;
    }

    if (launchedCombat !== null) {
      if (this.#activePreemptTaskSeq === myTaskSeq) {
        this.#activePreemptTaskSeq = null;
      }
      await launchedCombat;
    } else {
      if (this.#activePreemptTaskSeq === myTaskSeq) {
        this.#activePreemptTaskSeq = null;
        this.#forageCombatPreempting = false;
      }
      // 若 suspendActiveForCombat 已把原持久模式挂起但随后因玩家喊停（非切模式/急停/反射）取消启动协战，必须主动恢复原模式避免永久挂死
      if (
        !this.#suppressResumeAfterCancel &&
        this.#deps.isOperational() &&
        !this.#deps.isReflexActive() &&
        this.#deps.getModeGeneration() === suspendedGen &&
        suspendedGen !== null
      ) {
        this.#resumeModeAfterCombat(suspendedGen);
      } else {
        this.#deps.reconcileIdleAfterCombat?.();
        this.#deps.publishStateNow(true);
      }
    }
  }

  createSuspendedForageToken(): CombatRunToken {
    const token: CombatRunToken = {
      seq: ++this.#runtimeCombatSeq,
      active: true,
      abortController: new AbortController(),
    };
    this.#suppressResumeAfterCancel = false;
    this.#runtimeCombatToken = token;
    this.#forageCombatPreempting = true;
    return token;
  }

  launchRuntimeCombatAndResume(
    expectedGen: number | null,
    combatToken: CombatRunToken,
  ): Promise<void> {
    const runTask = (async () => {
      try {
        const checkAllowed = (): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
          if (!combatToken.active || this.#runtimeCombatToken !== combatToken) {
            return { ok: false, reason: 'interrupted' };
          }
          if (combatToken.abortController.signal.aborted) {
            return { ok: false, reason: 'interrupted' };
          }
          if (!this.#deps.isOperational()) return { ok: false, reason: 'interrupted' };
          if (this.#deps.isReflexActive()) return { ok: false, reason: 'reflex-active' };
          return { ok: true };
        };
        const getBot = (): McBotLike => {
          const chk = checkAllowed();
          if (!chk.ok) throw new Error(chk.reason);
          return this.#deps.getScopedBot(combatToken);
        };
        const makePrimCtx = (budgetMs: number, callSignal?: AbortSignal): PrimitiveContext => {
          const cereBackend = this.#deps.resolveEntityCerebellumBackend?.();
          return {
            entityId: this.#deps.entityId,
            remainingMs: budgetMs,
            now: this.#deps.now(),
            resolveEntityPosition: (handle: string) => this.#deps.resolveEntityPosition(handle),
            checkAlive: () => {
              if (callSignal?.aborted || combatToken.abortController.signal.aborted) {
                return { ok: false, reason: 'call-timeout' };
              }
              return checkAllowed();
            },
            ...(cereBackend !== undefined ? { cerebellumBackend: cereBackend } : {}),
            ...(callSignal !== undefined ? { signal: callSignal } : {}),
          };
        };
        await this.runCombatAssistLoop({
          getBot,
          checkAllowed,
          makePrimCtx,
          tokenSignal: combatToken.abortController.signal,
          maxDurationMs: 9_500,
        });
      } finally {
        const wasCurrentToken = this.#runtimeCombatToken === combatToken;
        const wasCancelledByCaller = !combatToken.active || this.#suppressResumeAfterCancel;
        combatToken.active = false;
        if (wasCurrentToken) {
          this.#runtimeCombatToken = null;
          this.#forageCombatPreempting = false;
        }
        if (
          expectedGen !== null &&
          !wasCancelledByCaller &&
          this.#deps.isOperational() &&
          !this.#deps.isReflexActive() &&
          this.#deps.getModeGeneration() === expectedGen
        ) {
          this.#resumeModeAfterCombat(expectedGen);
        } else {
          this.#deps.reconcileIdleAfterCombat?.();
          this.#deps.publishStateNow(true);
        }
      }
    })();

    this.#runtimeCombatPromise = runTask;
    return runTask.finally(() => {
      if (this.#runtimeCombatPromise === runTask) {
        this.#runtimeCombatPromise = null;
      }
    });
  }
}
