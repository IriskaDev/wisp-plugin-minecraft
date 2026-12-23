/**
 * Minecraft 战术进化运行时管理器（`McTacticRuntime`）与插件级槽位注册。
 *
 * 职责：
 *   1. 将 `combat_engage`、`combat_assist` 与 `encounter_reaction` 三个槽位注册进 `@wisp/plugin-api` `ctx.reflection`（域 `game:minecraft`）；
 *   2. 维护每实体 `TacticStore` 战术库与伙伴路由表 `router.json`（冒烟通过的新方案自动以 `auto_trial` 试跑挂载；伙伴随时可用 `mc_tactic` 固定/更换/退回默认，零 10 场锁定门槛）；
 *   3. 三槽位均走「命中路由则热沙箱执行 → 未设或崩溃/连败自动回退默认基线」闭环；
 *   4. 全槽位无截断写入完整 `timelineText` 与数值战绩（层 1 有界 FIFO 实时记录 + 层 2 独立战术对照参考）。
 */

import type { Context } from '@deepseek-ai/cordis';
import type {
  Json as PluginJson,
  ReflectionExperimentReference,
  ReflectionService,
  ReflectionTrialInput,
  ReflectionTrialOutcome,
} from '@wisp/plugin-api';
import type { SandboxPrimitiveBridge } from '../sandbox/types.js';
import type { CombatPerceptionTracker } from './combat-perception.js';
import {
  buildCompositionSignature,
  canonicalMatcherKey,
  resolvePartnerRoute,
} from './tactic-router.js';
import { TacticSandboxPool } from './tactic-sandbox.js';
import { runTacticSmokeTest } from './tactic-smoke-test.js';
import {
  BASELINE_ASSIST_DEFAULT_ID,
  BASELINE_ENCOUNTER_STEP_BACK_ID,
  BASELINE_ENGAGE_CHARGE_ID,
  BASELINE_ENGAGE_FLEE_ID,
  TacticStore,
  createBuiltinBaselineTactics,
} from './tactic-store.js';
import type {
  CombatSnapshot,
  CombatTacticSlot,
  EncounterTriggerKind,
  McTacticListResult,
  PartnerTacticLibraryItem,
  PartnerTacticStats,
  SmokeTestReport,
  TacticMatcher,
  TacticRecord,
  TacticRouterConfig,
  TacticRouterRule,
} from './types.js';
import {
  COMBAT_TACTIC_SLOTS,
  MC_DEFAULT_MIN_TRIALS,
  MC_REFLECTION_DOMAIN,
  computeMatcherSpecificity,
} from './types.js';

export interface OptionalReflectionHost {
  readonly reflection?: ReflectionService;
}

export function getOptionalReflectionService(ctx: Context): ReflectionService | null {
  try {
    const reflectObj = Reflect.get(ctx, 'reflect') as
      | { readonly get?: (name: string, strict?: boolean) => unknown }
      | undefined;
    if (reflectObj && typeof reflectObj.get === 'function') {
      const svc = reflectObj.get('reflection', false);
      return svc ? (svc as ReflectionService) : null;
    }
    const direct = Reflect.get(ctx, 'reflection') as ReflectionService | undefined;
    return direct ?? null;
  } catch {
    return null;
  }
}

function registerSlotsOnService(reflectionSvc: ReflectionService): () => void {
  const disposers = [
    reflectionSvc.registerSlot({
      domain: MC_REFLECTION_DOMAIN,
      slot: 'combat_engage',
      displayName: 'MC 主动迎敌与拉扯战术',
      description: '调用 fight_hostile 主动开战时，面对不同敌怪与组合如何切武、拉扯、绕侧、持盾格挡或撤退的整场交战战术',
      minTrials: MC_DEFAULT_MIN_TRIALS,
      contextDimensions: ['foeKey', 'countTier', 'hasRanged', 'hasExplosive', 'isEnclosed'],
      primaryMetrics: ['damageTaken', 'hpDelta', 'durationMs', 'kills', 'hitsLanded'],
      reflectionGuide:
        '重点关注 `combatSnapshot()` 提供的敌我位置、趋近速度 `closingSpeed`、敌方 `facingSelfDot`、`isDrawingBow`/`handActiveMs`、`isIgnited`/`fuseRemainingEstMs`、`projectiles[].etaMs`/`lateralDodgeDir`、`self.food` 与左右翼/掩体 `flankBearings`、`terrain.nearestCover`（必要时可先靠掩体或拉距后调用 `api.actions.eat({ itemName? })` 进食）。新脚本经冒烟检验后入战术库并附自然语言 `summary`，除非伙伴已手动固定同条件规则，否则会自动以试跑路由（`auto_trial`）上线并在崩溃或连败时自动回退默认；调 `reflection_query_trials` 可读取完整未截断过程轨迹。',
    }),
    reflectionSvc.registerSlot({
      domain: MC_REFLECTION_DOMAIN,
      slot: 'combat_assist',
      displayName: 'MC 日常伴随自卫与护主反击',
      description: '在闲暇、护卫（guard）或 accompany/gather 期间遭敌怪袭击或主人遇险时，在保护护栏与预算时间内运行的自卫反击/护主战术（<= 10000ms）',
      minTrials: MC_DEFAULT_MIN_TRIALS,
      contextDimensions: ['foeKey', 'countTier', 'triggeredByOwner', 'hasRanged', 'hasExplosive'],
      primaryMetrics: ['damageTaken', 'hpDelta', 'durationMs', 'attacksIssued', 'shieldBlocks', 'retreats'],
      reflectionGuide:
        '入口导出 `export async function assist(api, params)`（`params` 含 `maxDurationMs`、`ownerName`、`triggeredByOwner`、`initialTargetHandle`、`snapshot`）。注意外层护栏会处理冷却、玩家喊停与 ≤10s 时限，脚本须随时检查 `api.aborted` 并注意保护自己与主人（可结合 `snapshot.self.food` 与 `snapshot.terrain.nearestCover` 调用 `api.actions.eat({ itemName? })`）；新方案过冒烟后会自动试跑挂载（若伙伴未手动固定同条件规则），连续失利或崩溃会自动卸载回默认。',
    }),
    reflectionSvc.registerSlot({
      domain: MC_REFLECTION_DOMAIN,
      slot: 'encounter_reaction',
      displayName: 'MC 突发遇怪第一反应',
      description: '突然遇敌、受击或听见苦力怕引信滋滋声时，毫秒级第一瞬间的瞬时防御/拉距反应（<= 1500ms）',
      minTrials: MC_DEFAULT_MIN_TRIALS,
      contextDimensions: ['foeKey', 'countTier', 'triggerKind', 'isEnclosed', 'hasShield'],
      primaryMetrics: ['damageTaken', 'hpDelta', 'durationMs'],
      reflectionGuide:
        '遇怪反应由预热沙箱热执行且硬限时 1500ms：只做干脆的瞬时第一拍动作（例如看清弓箭方向立刻举盾 `shieldControl` 格挡首箭，或朝最大 `openEscapeBearings` 方向 `sprintJumpBack` 拉开距离）；常规进食约需 1600ms，不适合放在 1500ms 瞬时反应内，建议放在 `combat_assist` / `combat_engage` 拉开掩体后执行。不得死循环或长时间占用；新方案过冒烟后会自动试跑挂载（伙伴可用 `mc_tactic` 固定/更换或 reset 停用）。',
    }),
  ];

  return () => {
    for (const d of disposers) {
      try {
        d();
      } catch {
        /* ignore */
      }
    }
  };
}

/**
 * 在根 `ctx` 上安全注册 Minecraft 的两个可演化战术槽位（兼容 `reflection` 未加载或后加载场景）。
 */
export function registerMcCombatReflectionSlots(ctx: Context): () => void {
  if (typeof (ctx as { inject?: unknown }).inject === 'function') {
    const fiber = ctx.inject(['reflection'], (subCtx) => {
      const svc = getOptionalReflectionService(subCtx);
      if (!svc || typeof svc.registerSlot !== 'function') return;
      const disposeSlots = registerSlotsOnService(svc);
      subCtx.effect(() => () => disposeSlots(), 'mc-combat-reflection-slots');
    });
    return () => {
      try {
        void (fiber as { dispose?: () => Promise<void> }).dispose?.();
      } catch {
        /* ignore */
      }
    };
  }

  const reflectionSvc = getOptionalReflectionService(ctx);
  if (!reflectionSvc || typeof reflectionSvc.registerSlot !== 'function') {
    return () => {};
  }
  return registerSlotsOnService(reflectionSvc);
}

export function sanitizePartnerSummary(raw?: string, fallback?: string): string {
  const chosen = (typeof raw === 'string' && raw.trim() !== '' ? raw : fallback ?? '').trim();
  if (chosen === '') return '按当前战况灵活调整战斗与应对方式';
  const cleaned = chosen
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\b(?:mc_tactic[a-z_]*|expId|trialId|artifactRef|router\.json|sandbox|eval|rpc)\b/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const text = cleaned !== '' ? cleaned : '按当前战况灵活调整战斗与应对方式';
  return [...text].slice(0, 160).join('');
}

export interface McTacticRuntimeDeps {
  readonly entityId: string;
  readonly dataDir: string;
  readonly getReflection?: () => ReflectionService | null | undefined;
  readonly perception: CombatPerceptionTracker;
  readonly getBotHealth: () => number | null;
  readonly buildSnapshot: (opts?: { readonly maxDistance?: number; readonly targetName?: string }) => CombatSnapshot | null;
  readonly buildBridge: (opts?: {
    readonly slot?: CombatTacticSlot;
    readonly ignoreDanger?: boolean;
    readonly onCombatSnapshot?: (snap: CombatSnapshot) => void;
    readonly onHitRecorded?: () => void;
    readonly onShieldBlocked?: () => void;
    readonly onRetreatRecorded?: () => void;
  }) => SandboxPrimitiveBridge;
  readonly now?: () => number;
  readonly onTacticProposed?: (notice: {
    readonly tacticId: string;
    readonly slot: CombatTacticSlot;
    readonly name: string;
    readonly summary: string;
    readonly autoMounted?: boolean;
  }) => void;
  readonly onTacticRolledBack?: (notice: {
    readonly tacticId: string;
    readonly slot: CombatTacticSlot;
    readonly name: string;
    readonly reason: string;
  }) => void;
  /**
   * 可选脚本体积上限（UTF-8 字节，由插件配置透传）。
   * 省略 / `0` / 负数表示不限制；显式有限正数时对战术脚本与冒烟试跑生效。
   */
  readonly maxScriptBytes?: number;
}

export interface EngageTacticExecutionResult {
  readonly ok: boolean;
  readonly outcome: 'success' | 'partial' | 'failure' | 'died' | 'aborted';
  readonly expId: string;
  readonly fallbackUsed: boolean;
  readonly rerouteCount: number;
  readonly durationMs: number;
  readonly damageTaken: number;
  readonly hpDelta: number;
  readonly detail?: string;
}

export type CombatAssistTacticOutcome =
  | {
      readonly handled: true;
      readonly expId: string;
      readonly tacticName: string;
      readonly result: {
        readonly ok: boolean;
        readonly outcome: 'engaged' | 'retreat' | 'noop' | 'interrupted' | 'timeout';
        readonly reason?: string;
        readonly attacksIssued: number;
        readonly shieldBlocks: number;
        readonly retreats: number;
      };
      readonly durationMs: number;
    }
  | {
      readonly handled: false;
      readonly fallbackFromCrash: boolean;
      readonly fallbackReason?: 'crashed' | 'timeout' | 'validation-failed';
      readonly baselineExpId: string;
      readonly context: Readonly<Record<string, PluginJson>>;
      readonly snapshot: CombatSnapshot | null;
    };

export type EncounterReactionOutcome =
  | {
      readonly handled: true;
      readonly expId: string;
      readonly tacticName: string;
      readonly ok: boolean;
      readonly fallbackUsed: boolean;
      readonly durationMs: number;
    }
  | {
      readonly handled: false;
      readonly baselineExpId: string;
      readonly context: Readonly<Record<string, PluginJson>>;
    };

export class McTacticRuntime {
  readonly #deps: McTacticRuntimeDeps;
  readonly #now: () => number;
  readonly #store: TacticStore;
  readonly #pool: TacticSandboxPool;
  readonly #activeSmokePools = new Set<TacticSandboxPool>();
  #cachedTactics: Map<string, TacticRecord> = new Map();
  #cachedRouter: TacticRouterConfig = {
    version: 1,
    routes: { combat_engage: [], combat_assist: [], encounter_reaction: [] },
    suppressedAutoTacticIds: [],
    updatedAtMs: 0,
  };
  readonly #autoTrialStreaks = new Map<
    string,
    { consecutiveFailures: number; recentDeaths: number; observedTrials: number }
  >();
  #routerLoaded = false;
  #routerEpoch = 0;
  #routerWriteChain: Promise<unknown> = Promise.resolve();
  #baselinesSynced = false;
  #unsubChange: (() => void) | null = null;
  #disposed = false;

  constructor(deps: McTacticRuntimeDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#store = new TacticStore(deps.dataDir);
    this.#pool = new TacticSandboxPool();
  }

  get pool(): TacticSandboxPool {
    return this.#pool;
  }

  get store(): TacticStore {
    return this.#store;
  }

  async init(): Promise<void> {
    if (this.#disposed) return;
    await this.#pool.warmup();
    if (this.#disposed) return;
    await this.reloadCache();
    if (this.#disposed) return;
    this.#subscribeReflectionChanges();
  }

  #subscribeReflectionChanges(): void {
    if (this.#disposed || this.#unsubChange !== null) return;
    const svc = this.#deps.getReflection?.();
    if (!svc || typeof svc.onExperimentChanged !== 'function') return;
    this.#unsubChange = svc.onExperimentChanged((ev) => {
      if (this.#disposed || ev.entityId !== this.#deps.entityId || ev.domain !== MC_REFLECTION_DOMAIN) return;
      const cur = this.#cachedTactics.get(ev.experiment.expId);
      if (cur) {
        const updated: TacticRecord = {
          ...cur,
          status: ev.experiment.status,
          updatedAtMs: ev.experiment.updatedAtMs,
        };
        this.#cachedTactics.set(updated.expId, updated);
        void this.#store.updateStatus(this.#deps.entityId, updated.expId, ev.experiment.status, updated.updatedAtMs);
      }
    });
  }

  async syncBaselines(): Promise<void> {
    if (this.#baselinesSynced) return;
    const svc = this.#deps.getReflection?.();
    if (!svc) return;
    this.#baselinesSynced = true;
    const baselines = createBuiltinBaselineTactics(this.#now());
    try {
      const existing = await svc.listExperiments(this.#deps.entityId, { domain: MC_REFLECTION_DOMAIN });
      const existingIds = new Set(existing.map((e) => e.expId));
      for (const base of baselines) {
        if (existingIds.has(base.expId)) continue;
        await svc.registerExperiment(this.#deps.entityId, {
          expId: base.expId,
          domain: MC_REFLECTION_DOMAIN,
          slot: base.slot,
          name: base.name,
          version: base.version,
          matcher: base.matcher as unknown as Readonly<Record<string, PluginJson>>,
          specificity: base.specificity,
          artifactRef: `tactic:${base.slot}:${base.expId}`,
          rationale: base.rationale,
          status: 'baseline',
          minTrials: MC_DEFAULT_MIN_TRIALS,
        });
      }
    } catch {
      this.#baselinesSynced = false;
    }
  }

  async reloadCache(): Promise<readonly TacticRecord[]> {
    const routerEpochBefore = this.#routerEpoch;
    const [localList, routerCfg] = await Promise.all([
      this.#store.list(this.#deps.entityId),
      this.#store.loadRouter(this.#deps.entityId),
    ]);
    if (this.#disposed) return [...this.#cachedTactics.values()];
    if (routerEpochBefore === this.#routerEpoch) {
      this.#cachedRouter = routerCfg;
      this.#routerLoaded = true;
    }
    const nextMap = new Map<string, TacticRecord>();
    for (const item of localList) {
      nextMap.set(item.expId, item);
    }

    const svc = this.#deps.getReflection?.();
    if (svc) {
      try {
        const kernelList = await svc.listExperiments(this.#deps.entityId, { domain: MC_REFLECTION_DOMAIN });
        if (this.#disposed) return [...this.#cachedTactics.values()];
        for (const kExp of kernelList) {
          const local = nextMap.get(kExp.expId);
          if (local) {
            const keepLocalCrashed =
              local.status === 'crashed' &&
              kExp.status === 'testing' &&
              kExp.version <= local.version &&
              local.updatedAtMs >= kExp.updatedAtMs;
            nextMap.set(kExp.expId, {
              ...local,
              status: keepLocalCrashed ? local.status : kExp.status,
              version: Math.max(local.version, kExp.version),
              updatedAtMs: Math.max(local.updatedAtMs, kExp.updatedAtMs),
            });
          }
        }
      } catch {
        /* fallback to local store statuses */
      }
    }

    if (this.#disposed) return [...this.#cachedTactics.values()];
    this.#cachedTactics = nextMap;
    await this.#hydrateAutoTrialRoutesIfNeeded(nextMap);
    return [...nextMap.values()];
  }

  async listTactics(slot?: CombatTacticSlot): Promise<readonly TacticRecord[]> {
    const all = await this.reloadCache();
    return slot ? all.filter((t) => t.slot === slot) : all;
  }

  async inspectTactic(expId: string): Promise<TacticRecord | null> {
    await this.reloadCache();
    return this.#cachedTactics.get(expId) ?? (await this.#store.findByExpId(this.#deps.entityId, expId));
  }

  async #runIsolatedSmokeTest(input: {
    readonly slot: CombatTacticSlot;
    readonly code: string;
    readonly matcher: TacticMatcher;
  }): Promise<SmokeTestReport> {
    if (this.#disposed) {
      return {
        ok: false,
        diagnostics: [{ code: 'SMOKE_DISPOSED', message: 'McTacticRuntime disposed' }],
        scenarios: [],
      };
    }
    // 离线 3 场景冒烟使用独立短生命周期沙箱池，避免独占 #pool 阻塞实时 encounter_reaction / engage
    const smokePool = new TacticSandboxPool();
    this.#activeSmokePools.add(smokePool);
    try {
      return await runTacticSmokeTest({
        slot: input.slot,
        code: input.code,
        matcher: input.matcher,
        pool: smokePool,
        ...(this.#deps.maxScriptBytes !== undefined && this.#deps.maxScriptBytes > 0
          ? { maxScriptBytes: this.#deps.maxScriptBytes }
          : {}),
      });
    } finally {
      this.#activeSmokePools.delete(smokePool);
      await smokePool.dispose();
    }
  }

  async testTacticCandidate(input: {
    readonly slot: CombatTacticSlot;
    readonly code: string;
    readonly matcher: TacticMatcher;
  }): Promise<SmokeTestReport> {
    return await this.#runIsolatedSmokeTest(input);
  }

  async proposeTactic(input: {
    readonly slot: CombatTacticSlot;
    readonly expId?: string;
    readonly name: string;
    readonly summary?: string;
    readonly matcher: TacticMatcher;
    readonly rationale: string;
    readonly code: string;
  }): Promise<{
    readonly ok: boolean;
    readonly record?: TacticRecord;
    readonly smokeReport: SmokeTestReport;
    readonly autoMounted?: boolean;
    readonly error?: string;
  }> {
    const smokeReport = await this.#runIsolatedSmokeTest({
      slot: input.slot,
      code: input.code,
      matcher: input.matcher,
    });
    if (!smokeReport.ok) {
      return {
        ok: false,
        smokeReport,
        error: smokeReport.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ') || '3-scenario smoke test failed',
      };
    }

    const nowMs = this.#now();
    await this.reloadCache();
    const slotPrefix =
      input.slot === 'encounter_reaction'
        ? 'react'
        : input.slot === 'combat_assist'
          ? 'assist'
          : 'engage';
    const cleanBase =
      input.expId?.trim() ||
      `mc-${slotPrefix}-${nowMs.toString(36)}`;
    const expId = cleanBase.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);
    if (expId.startsWith('baseline_')) {
      return {
        ok: false,
        smokeReport,
        error: `禁止使用保留基线前缀 "baseline_" 作为战术 ID: ${expId}`,
      };
    }
    const existing = input.expId?.trim() ? this.#cachedTactics.get(expId) : undefined;
    if (existing && existing.slot !== input.slot) {
      return {
        ok: false,
        smokeReport,
        error: `战术 ID "${expId}" 已存在于槽位 ${existing.slot}，请更换 expId 后再写入 ${input.slot}`,
      };
    }
    const version = existing ? existing.version + 1 : 1;
    const specificity = computeMatcherSpecificity(input.matcher);
    const cleanSummary = sanitizePartnerSummary(input.summary, input.rationale);

    const record: TacticRecord = {
      expId,
      domain: MC_REFLECTION_DOMAIN,
      slot: input.slot,
      name: input.name.trim().slice(0, 60) || expId,
      summary: cleanSummary,
      version,
      matcher: input.matcher,
      specificity,
      status: 'testing',
      rationale: input.rationale.trim().slice(0, 200),
      code: input.code,
      minTrials: MC_DEFAULT_MIN_TRIALS,
      createdAtMs: existing?.createdAtMs ?? nowMs,
      updatedAtMs: nowMs,
    };

    // 入战术库并自动试跑挂载（伙伴手动固定的同条件规则保留优先权）
    await this.#store.save(this.#deps.entityId, record);
    this.#cachedTactics.set(record.expId, record);

    const svc = this.#deps.getReflection?.();
    let finalRecord: TacticRecord = record;
    if (svc) {
      await this.syncBaselines();
      const savedExp = await svc.registerExperiment(this.#deps.entityId, {
        expId: record.expId,
        domain: MC_REFLECTION_DOMAIN,
        slot: record.slot,
        name: record.name,
        version: record.version,
        matcher: record.matcher as unknown as Readonly<Record<string, PluginJson>>,
        specificity: record.specificity,
        artifactRef: `tactic:${record.slot}:${record.expId}`,
        rationale: record.rationale,
        status: 'testing',
        minTrials: MC_DEFAULT_MIN_TRIALS,
      });
      finalRecord = { ...record, status: savedExp.status };
      this.#cachedTactics.set(finalRecord.expId, finalRecord);
    }

    this.#autoTrialStreaks.delete(finalRecord.expId);
    const { autoMounted } = await this.#mountAutoTrialRoute(finalRecord);

    this.#deps.onTacticProposed?.({
      tacticId: finalRecord.expId,
      slot: finalRecord.slot,
      name: finalRecord.name,
      summary: finalRecord.summary ?? cleanSummary,
      autoMounted,
    });

    return { ok: true, record: finalRecord, smokeReport, autoMounted };
  }

  #sortSlotRules(rules: readonly TacticRouterRule[]): TacticRouterRule[] {
    const partnerPrio = (r: TacticRouterRule): number => (r.source === 'auto_trial' ? 0 : 1);
    return [...rules].sort(
      (a, b) =>
        b.specificity - a.specificity ||
        partnerPrio(b) - partnerPrio(a) ||
        b.updatedAtMs - a.updatedAtMs ||
        (a.ruleId < b.ruleId ? 1 : a.ruleId > b.ruleId ? -1 : 0),
    );
  }

  async #hydrateAutoTrialRoutesIfNeeded(tacticsMap: ReadonlyMap<string, TacticRecord>): Promise<void> {
    if (this.#disposed) return;
    const isReadyTactic = (t: TacticRecord | undefined, slot: CombatTacticSlot): t is TacticRecord =>
      Boolean(
        t &&
          t.slot === slot &&
          !t.expId.startsWith('baseline_') &&
          (t.status === 'testing' || t.status === 'proven'),
      );

    const suppressedMem = new Set(this.#cachedRouter.suppressedAutoTacticIds ?? []);
    let needsUpdate = false;

    for (const slot of COMBAT_TACTIC_SLOTS) {
      const rules = this.#cachedRouter.routes[slot];
      const mountedIds = new Set<string>();
      const partnerOccupiedKeys = new Set<string>();

      for (const r of rules) {
        const target = tacticsMap.get(r.tacticId);
        const ready = isReadyTactic(target, slot);
        if (r.source === 'auto_trial' && (!ready || suppressedMem.has(r.tacticId))) {
          needsUpdate = true;
        }
        if (r.source !== 'auto_trial' || (ready && !suppressedMem.has(r.tacticId))) {
          mountedIds.add(r.tacticId);
          if (r.source !== 'auto_trial' && ready) {
            partnerOccupiedKeys.add(canonicalMatcherKey(r.matcher));
          }
        }
      }

      if (!needsUpdate) {
        for (const t of tacticsMap.values()) {
          if (!isReadyTactic(t, slot) || suppressedMem.has(t.expId) || mountedIds.has(t.expId)) {
            continue;
          }
          if (!partnerOccupiedKeys.has(canonicalMatcherKey(t.matcher))) {
            needsUpdate = true;
            break;
          }
        }
      }
      if (needsUpdate) break;
    }

    if (!needsUpdate) return;

    await this.#withRouterLock(async () => {
      if (this.#disposed) return;
      const current = await this.#store.loadRouter(this.#deps.entityId);
      const suppressed = new Set(current.suppressedAutoTacticIds ?? []);
      const nextRoutes: Record<CombatTacticSlot, readonly TacticRouterRule[]> = {
        combat_engage: current.routes.combat_engage,
        combat_assist: current.routes.combat_assist,
        encounter_reaction: current.routes.encounter_reaction,
      };
      const nowMs = this.#now();

      for (const slot of COMBAT_TACTIC_SLOTS) {
        const kept: TacticRouterRule[] = [];
        const mountedIds = new Set<string>();
        const occupiedMatcherKeys = new Set<string>();

        for (const r of current.routes[slot]) {
          const target = tacticsMap.get(r.tacticId);
          const ready = isReadyTactic(target, slot);
          if (r.source === 'auto_trial') {
            if (!ready || suppressed.has(r.tacticId)) continue;
            const mKey = canonicalMatcherKey(r.matcher);
            if (occupiedMatcherKeys.has(mKey)) continue;
            occupiedMatcherKeys.add(mKey);
            mountedIds.add(r.tacticId);
            kept.push(r);
          } else {
            kept.push(r);
            mountedIds.add(r.tacticId);
            if (ready) {
              occupiedMatcherKeys.add(canonicalMatcherKey(r.matcher));
            }
          }
        }

        const unmountedReady = [...tacticsMap.values()]
          .filter((t) => isReadyTactic(t, slot) && !suppressed.has(t.expId) && !mountedIds.has(t.expId))
          .sort(
            (a, b) =>
              b.updatedAtMs - a.updatedAtMs ||
              b.version - a.version ||
              b.specificity - a.specificity ||
              a.expId.localeCompare(b.expId),
          );

        for (const tactic of unmountedReady) {
          const mKey = canonicalMatcherKey(tactic.matcher);
          if (occupiedMatcherKeys.has(mKey)) continue;
          occupiedMatcherKeys.add(mKey);
          mountedIds.add(tactic.expId);
          kept.push({
            ruleId: `auto-${slot}-${tactic.expId}`,
            slot,
            matcher: tactic.matcher,
            tacticId: tactic.expId,
            specificity: computeMatcherSpecificity(tactic.matcher),
            updatedAtMs: tactic.updatedAtMs > 0 ? tactic.updatedAtMs : nowMs,
            source: 'auto_trial',
          });
        }

        nextRoutes[slot] = this.#sortSlotRules(kept);
      }

      const nextConfig: TacticRouterConfig = {
        version: 1,
        routes: nextRoutes,
        suppressedAutoTacticIds: [...suppressed],
        updatedAtMs: nowMs,
      };
      const sameRoutes = JSON.stringify(current.routes) === JSON.stringify(nextConfig.routes);
      const sameSuppressed =
        JSON.stringify(current.suppressedAutoTacticIds ?? []) ===
        JSON.stringify(nextConfig.suppressedAutoTacticIds ?? []);
      if (sameRoutes && sameSuppressed) return;

      await this.#store.saveRouter(this.#deps.entityId, nextConfig);
      this.#routerEpoch += 1;
      this.#cachedRouter = nextConfig;
      this.#routerLoaded = true;
    });
  }

  async #mountAutoTrialRoute(tactic: TacticRecord): Promise<{ readonly autoMounted: boolean }> {
    return await this.#withRouterLock(async () => {
      const current = await this.#store.loadRouter(this.#deps.entityId);
      const nowMs = this.#now();
      const targetKey = canonicalMatcherKey(tactic.matcher);
      const specificity = computeMatcherSpecificity(tactic.matcher);
      const nextSuppressed = (current.suppressedAutoTacticIds ?? []).filter((id) => id !== tactic.expId);

      const slotRules = current.routes[tactic.slot];
      const existingSameKey = slotRules.find((r) => canonicalMatcherKey(r.matcher) === targetKey);
      const pinnedOtherByPartner =
        existingSameKey !== undefined &&
        existingSameKey.source !== 'auto_trial' &&
        existingSameKey.tacticId !== tactic.expId &&
        (() => {
          const pinned = this.#cachedTactics.get(existingSameKey.tacticId);
          return pinned !== undefined && (pinned.status === 'testing' || pinned.status === 'proven');
        })();

      if (pinnedOtherByPartner) {
        if (nextSuppressed.length !== (current.suppressedAutoTacticIds ?? []).length) {
          const nextConfig: TacticRouterConfig = {
            version: 1,
            routes: current.routes,
            suppressedAutoTacticIds: nextSuppressed,
            updatedAtMs: nowMs,
          };
          await this.#store.saveRouter(this.#deps.entityId, nextConfig);
          this.#routerEpoch += 1;
          this.#cachedRouter = nextConfig;
          this.#routerLoaded = true;
        }
        return { autoMounted: false };
      }

      const preservePartnerPin =
        existingSameKey !== undefined &&
        existingSameKey.source !== 'auto_trial' &&
        existingSameKey.tacticId === tactic.expId;

      const filtered = slotRules.filter((r) => {
        if (r.tacticId === tactic.expId && r.source === 'auto_trial') return false;
        if (canonicalMatcherKey(r.matcher) === targetKey) return false;
        return true;
      });

      const rule: TacticRouterRule = {
        ruleId: preservePartnerPin ? existingSameKey!.ruleId : `auto-${tactic.slot}-${tactic.expId}`,
        slot: tactic.slot,
        matcher: tactic.matcher,
        tacticId: tactic.expId,
        specificity,
        updatedAtMs: nowMs,
        source: preservePartnerPin ? 'partner' : 'auto_trial',
      };

      const nextConfig: TacticRouterConfig = {
        version: 1,
        routes: {
          ...current.routes,
          [tactic.slot]: this.#sortSlotRules([...filtered, rule]),
        },
        suppressedAutoTacticIds: nextSuppressed,
        updatedAtMs: nowMs,
      };
      await this.#store.saveRouter(this.#deps.entityId, nextConfig);
      this.#routerEpoch += 1;
      this.#cachedRouter = nextConfig;
      this.#routerLoaded = true;
      return { autoMounted: true };
    });
  }

  #isActiveAutoTrialRule(slot: CombatTacticSlot, expId: string): boolean {
    return this.#cachedRouter.routes[slot].some(
      (r) => r.tacticId === expId && r.source === 'auto_trial',
    );
  }

  async #unmountAutoTrialOnRollback(tactic: TacticRecord, reason: string): Promise<void> {
    let removed = false;
    await this.#withRouterLock(async () => {
      const current = await this.#store.loadRouter(this.#deps.entityId);
      const before = current.routes[tactic.slot];
      const after = before.filter((r) => !(r.tacticId === tactic.expId && r.source === 'auto_trial'));
      const suppressed = new Set(current.suppressedAutoTacticIds ?? []);
      const alreadySuppressed = suppressed.has(tactic.expId);
      if (after.length === before.length && alreadySuppressed) return;

      removed = after.length < before.length;
      suppressed.add(tactic.expId);
      const nextConfig: TacticRouterConfig = {
        version: 1,
        routes: {
          ...current.routes,
          [tactic.slot]: after,
        },
        suppressedAutoTacticIds: [...suppressed],
        updatedAtMs: this.#now(),
      };
      await this.#store.saveRouter(this.#deps.entityId, nextConfig);
      this.#routerEpoch += 1;
      this.#cachedRouter = nextConfig;
      this.#routerLoaded = true;
    });

    this.#autoTrialStreaks.delete(tactic.expId);
    if (removed) {
      this.#deps.onTacticRolledBack?.({
        tacticId: tactic.expId,
        slot: tactic.slot,
        name: tactic.name,
        reason,
      });
      try {
        this.#deps.getReflection?.()?.notifySignal(this.#deps.entityId, {
          domain: MC_REFLECTION_DOMAIN,
          slot: tactic.slot,
          kind: 'setback',
          summary: `自动试跑战术 "${tactic.name}" (${tactic.expId}) 回退默认：${reason}`,
        });
      } catch {
        /* do not block runtime on signal failure */
      }
    }
  }

  async #trackAutoTrialOutcome(tactic: TacticRecord, outcome: ReflectionTrialOutcome): Promise<void> {
    if (tactic.status !== 'testing' || tactic.expId.startsWith('baseline_')) return;
    if (!this.#isActiveAutoTrialRule(tactic.slot, tactic.expId)) return;

    const entry = this.#autoTrialStreaks.get(tactic.expId) ?? {
      consecutiveFailures: 0,
      recentDeaths: 0,
      observedTrials: 0,
    };
    entry.observedTrials += 1;
    if (outcome === 'success' || outcome === 'partial') {
      entry.consecutiveFailures = 0;
    } else if (outcome === 'failure' || outcome === 'timeout') {
      entry.consecutiveFailures += 1;
    } else if (outcome === 'died') {
      entry.consecutiveFailures += 1;
      entry.recentDeaths += 1;
    }
    this.#autoTrialStreaks.set(tactic.expId, entry);

    if (entry.consecutiveFailures >= 4) {
      await this.#unmountAutoTrialOnRollback(
        tactic,
        '连续 4 场试跑失利/超时，已自动卸载并回退默认打法',
      );
    } else if (entry.recentDeaths >= 2 && entry.observedTrials <= 4) {
      await this.#unmountAutoTrialOnRollback(
        tactic,
        '试跑初期多次阵亡，已自动卸载并回退默认打法',
      );
    }
  }

  getMountedRouteSummary(): {
    readonly total: number;
    readonly autoTrialCount: number;
    readonly partnerCount: number;
  } {
    let autoTrialCount = 0;
    let partnerCount = 0;
    for (const slot of COMBAT_TACTIC_SLOTS) {
      for (const rule of this.#cachedRouter.routes[slot]) {
        const tactic = this.#cachedTactics.get(rule.tacticId);
        if (!tactic || tactic.slot !== slot || tactic.status === 'retired' || tactic.status === 'crashed') {
          continue;
        }
        if (rule.source === 'auto_trial') {
          autoTrialCount += 1;
        } else {
          partnerCount += 1;
        }
      }
    }
    return {
      total: autoTrialCount + partnerCount,
      autoTrialCount,
      partnerCount,
    };
  }

  #withRouterLock<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#routerWriteChain.then(work, work);
    this.#routerWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async reloadRouter(): Promise<TacticRouterConfig> {
    const routerEpochBefore = this.#routerEpoch;
    const cfg = await this.#store.loadRouter(this.#deps.entityId);
    if (!this.#disposed && routerEpochBefore === this.#routerEpoch) {
      this.#cachedRouter = cfg;
      this.#routerLoaded = true;
    }
    return this.#cachedRouter;
  }

  async #ensureRouterAndCacheLoaded(): Promise<void> {
    if (this.#cachedTactics.size === 0 || !this.#routerLoaded) {
      await this.reloadCache();
    }
  }

  async listPartnerTactics(slot?: CombatTacticSlot): Promise<McTacticListResult> {
    await this.reloadCache();
    const router = this.#cachedRouter;

    const statsByExp = new Map<string, PartnerTacticStats>();
    const svc = this.#deps.getReflection?.();
    let loadedFromRefs = false;
    if (svc && typeof svc.listExperimentReferences === 'function') {
      try {
        const refs: readonly ReflectionExperimentReference[] =
          await svc.listExperimentReferences(this.#deps.entityId, {
            domain: MC_REFLECTION_DOMAIN,
            ...(slot ? { slot } : {}),
          });
        loadedFromRefs = true;
        for (const r of refs) {
          const n = r.totalTrials;
          const wins = r.outcomeCounts.success ?? 0;
          const deaths = r.outcomeCounts.died ?? 0;
          const crashes = (r.outcomeCounts.crashed ?? 0) + (r.outcomeCounts.timeout ?? 0);
          const avgDmg = r.metrics['damageTaken']?.avg ?? 0;
          statsByExp.set(r.expId, {
            trials: n,
            winRate: n > 0 ? Math.round((wins / n) * 100) / 100 : 0,
            deathRate: n > 0 ? Math.round((deaths / n) * 100) / 100 : 0,
            crashes,
            avgDamageTaken: Math.round(avgDmg * 100) / 100,
          });
        }
      } catch {
        /* fallback to queryTrials below */
      }
    }
    if (!loadedFromRefs && svc && typeof svc.queryTrials === 'function') {
      try {
        const trials = await svc.queryTrials(this.#deps.entityId, {
          domain: MC_REFLECTION_DOMAIN,
          ...(slot ? { slot } : {}),
          limit: 400,
        });
        const buckets = new Map<string, { n: number; w: number; d: number; c: number; dmgSum: number; dmgCnt: number }>();
        for (const t of trials) {
          const b = buckets.get(t.expId) ?? { n: 0, w: 0, d: 0, c: 0, dmgSum: 0, dmgCnt: 0 };
          b.n += 1;
          if (t.outcome === 'success') b.w += 1;
          if (t.outcome === 'died') b.d += 1;
          if (t.outcome === 'crashed' || t.outcome === 'timeout') b.c += 1;
          if (typeof t.metrics['damageTaken'] === 'number') {
            b.dmgSum += t.metrics['damageTaken'];
            b.dmgCnt += 1;
          }
          buckets.set(t.expId, b);
        }
        for (const [eid, b] of buckets) {
          statsByExp.set(eid, {
            trials: b.n,
            winRate: b.n > 0 ? Math.round((b.w / b.n) * 100) / 100 : 0,
            deathRate: b.n > 0 ? Math.round((b.d / b.n) * 100) / 100 : 0,
            crashes: b.c,
            avgDamageTaken: b.dmgCnt > 0 ? Math.round((b.dmgSum / b.dmgCnt) * 100) / 100 : 0,
          });
        }
      } catch {
        /* ignore fallback analytics failure */
      }
    }

    const emptyStats: PartnerTacticStats = {
      trials: 0,
      winRate: 0,
      deathRate: 0,
      crashes: 0,
      avgDamageTaken: 0,
    };

    const mapRoutes = (s: CombatTacticSlot) =>
      router.routes[s].map((rule) => ({
        ruleId: rule.ruleId,
        tacticId: rule.tacticId,
        tacticName: this.#cachedTactics.get(rule.tacticId)?.name ?? rule.tacticId,
        matcher: rule.matcher,
        specificity: rule.specificity,
        updatedAtMs: rule.updatedAtMs,
        source: rule.source ?? 'partner',
      }));

    const library: PartnerTacticLibraryItem[] = [...this.#cachedTactics.values()]
      .filter((t) => (!slot || t.slot === slot) && t.status !== 'baseline' && !t.expId.startsWith('baseline_'))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.specificity - a.specificity)
      .map((t) => ({
        tacticId: t.expId,
        slot: t.slot,
        name: t.name,
        summary: sanitizePartnerSummary(t.summary, t.rationale),
        suggestedMatcher: t.matcher,
        specificity: t.specificity,
        availability:
          t.status === 'crashed'
            ? 'needs_fix'
            : t.status === 'retired'
              ? 'retired'
              : 'ready',
        version: t.version,
        stats: statsByExp.get(t.expId) ?? emptyStats,
        updatedAtMs: t.updatedAtMs,
      }));

    return {
      ok: true,
      routesBySlot: {
        combat_engage: slot && slot !== 'combat_engage' ? [] : mapRoutes('combat_engage'),
        combat_assist: slot && slot !== 'combat_assist' ? [] : mapRoutes('combat_assist'),
        encounter_reaction: slot && slot !== 'encounter_reaction' ? [] : mapRoutes('encounter_reaction'),
      },
      defaultFallbacks: {
        combat_engage: '未设置匹配规则时默认持最顺手武器正面迎敌（空手或逃跑模式自动拉开距离）',
        combat_assist: '未设置匹配规则时默认执行常规自卫反击、举盾格挡与低血护主避让',
        encounter_reaction: '未设置匹配规则时默认瞬间向安全方向退步拉开距离',
      },
      library,
    };
  }

  async setPartnerRoute(input: {
    readonly slot: CombatTacticSlot;
    readonly matcher: TacticMatcher;
    readonly tacticId: string;
  }): Promise<
    | { readonly ok: true; readonly rule: TacticRouterRule; readonly tacticName: string }
    | { readonly ok: false; readonly reason: string; readonly detail: string }
  > {
    if (!COMBAT_TACTIC_SLOTS.includes(input.slot)) {
      return { ok: false, reason: 'invalid_slot', detail: `未知战术槽位: ${String(input.slot)}` };
    }
    const cleanId = input.tacticId.trim();
    if (cleanId === '') {
      return { ok: false, reason: 'missing_tactic_id', detail: '请提供要挂载的战术 ID' };
    }
    await this.reloadCache();
    const tactic = this.#cachedTactics.get(cleanId);
    if (!tactic) {
      return { ok: false, reason: 'tactic_not_found', detail: `战术库中不存在 "${cleanId}"` };
    }
    if (tactic.slot !== input.slot) {
      return {
        ok: false,
        reason: 'slot_mismatch',
        detail: `战术 "${cleanId}" 适用于 ${tactic.slot}，不能挂载到 ${input.slot}`,
      };
    }
    if (tactic.status === 'baseline' || tactic.expId.startsWith('baseline_')) {
      return {
        ok: false,
        reason: 'baseline_is_default_fallback',
        detail: `内置默认基线 "${tactic.name}" 属于未配置路由时的兜底打法，无需挂载；要切回默认请改用 remove_route 或 reset`,
      };
    }
    if (tactic.status === 'crashed' || tactic.status === 'retired') {
      return {
        ok: false,
        reason: 'tactic_unavailable',
        detail: `战术 "${tactic.name}" 当前状态为 ${tactic.status}，暂不可挂载`,
      };
    }

    return await this.#withRouterLock(async () => {
      const current = await this.#store.loadRouter(this.#deps.entityId);
      const nowMs = this.#now();
      const targetKey = canonicalMatcherKey(input.matcher);
      const specificity = computeMatcherSpecificity(input.matcher);
      const existingSame = current.routes[input.slot].find(
        (r) => canonicalMatcherKey(r.matcher) === targetKey,
      );
      const ruleId =
        existingSame?.ruleId ??
        `rule-${input.slot}-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const rule: TacticRouterRule = {
        ruleId,
        slot: input.slot,
        matcher: input.matcher,
        tacticId: tactic.expId,
        specificity,
        updatedAtMs: nowMs,
        source: 'partner',
      };
      const remaining = current.routes[input.slot].filter(
        (r) => r.ruleId !== ruleId && canonicalMatcherKey(r.matcher) !== targetKey,
      );
      const updatedSlotRules = this.#sortSlotRules([...remaining, rule]);
      const nextSuppressed = (current.suppressedAutoTacticIds ?? []).filter((id) => id !== tactic.expId);
      const nextConfig: TacticRouterConfig = {
        version: 1,
        routes: {
          ...current.routes,
          [input.slot]: updatedSlotRules,
        },
        suppressedAutoTacticIds: nextSuppressed,
        updatedAtMs: nowMs,
      };
      await this.#store.saveRouter(this.#deps.entityId, nextConfig);
      this.#routerEpoch += 1;
      this.#cachedRouter = nextConfig;
      this.#routerLoaded = true;
      this.#autoTrialStreaks.delete(tactic.expId);
      return { ok: true, rule, tacticName: tactic.name };
    });
  }

  async removePartnerRoute(input: {
    readonly slot: CombatTacticSlot;
    readonly ruleId?: string;
    readonly matcher?: TacticMatcher;
  }): Promise<{ readonly ok: true; readonly removedCount: number } | { readonly ok: false; readonly reason: string; readonly detail: string }> {
    if (!COMBAT_TACTIC_SLOTS.includes(input.slot)) {
      return { ok: false, reason: 'invalid_slot', detail: `未知战术槽位: ${String(input.slot)}` };
    }
    const ruleId = input.ruleId?.trim();
    const hasMatcher = input.matcher !== undefined;
    if (!ruleId && !hasMatcher) {
      return { ok: false, reason: 'missing_selector', detail: 'remove_route 至少需要传入 ruleId 或 matcher' };
    }
    return await this.#withRouterLock(async () => {
      const current = await this.#store.loadRouter(this.#deps.entityId);
      const targetKey = hasMatcher && input.matcher ? canonicalMatcherKey(input.matcher) : null;
      const before = current.routes[input.slot];
      const removedIds: string[] = [];
      const after = before.filter((r) => {
        const dropById = Boolean(ruleId && r.ruleId === ruleId);
        const dropByMatcher = targetKey !== null && canonicalMatcherKey(r.matcher) === targetKey;
        if (dropById || dropByMatcher) {
          removedIds.push(r.tacticId);
          return false;
        }
        return true;
      });
      const removedCount = before.length - after.length;
      if (removedCount > 0) {
        const nextSuppressed = [...new Set([...(current.suppressedAutoTacticIds ?? []), ...removedIds])];
        const nextConfig: TacticRouterConfig = {
          version: 1,
          routes: {
            ...current.routes,
            [input.slot]: after,
          },
          suppressedAutoTacticIds: nextSuppressed,
          updatedAtMs: this.#now(),
        };
        await this.#store.saveRouter(this.#deps.entityId, nextConfig);
        this.#routerEpoch += 1;
        this.#cachedRouter = nextConfig;
        this.#routerLoaded = true;
      }
      return { ok: true, removedCount };
    });
  }

  async resetPartnerRoutes(slot?: CombatTacticSlot): Promise<{ readonly ok: true; readonly clearedSlots: readonly CombatTacticSlot[] }> {
    if (slot !== undefined && !COMBAT_TACTIC_SLOTS.includes(slot)) {
      return { ok: true, clearedSlots: [] };
    }
    return await this.#withRouterLock(async () => {
      const current = await this.#store.loadRouter(this.#deps.entityId);
      const clearedSlots: CombatTacticSlot[] = slot ? [slot] : [...COMBAT_TACTIC_SLOTS];
      const clearedSlotSet = new Set<CombatTacticSlot>(clearedSlots);
      const suppressed = new Set(current.suppressedAutoTacticIds ?? []);
      const nextRoutes: Record<CombatTacticSlot, readonly TacticRouterRule[]> = {
        combat_engage: current.routes.combat_engage,
        combat_assist: current.routes.combat_assist,
        encounter_reaction: current.routes.encounter_reaction,
      };
      for (const s of clearedSlots) {
        for (const r of current.routes[s]) {
          suppressed.add(r.tacticId);
        }
        nextRoutes[s] = [];
      }
      for (const t of this.#cachedTactics.values()) {
        if (clearedSlotSet.has(t.slot) && !t.expId.startsWith('baseline_') && t.status !== 'baseline') {
          suppressed.add(t.expId);
        }
      }
      const nextConfig: TacticRouterConfig = {
        version: 1,
        routes: nextRoutes,
        suppressedAutoTacticIds: [...suppressed],
        updatedAtMs: this.#now(),
      };
      await this.#store.saveRouter(this.#deps.entityId, nextConfig);
      this.#routerEpoch += 1;
      this.#cachedRouter = nextConfig;
      this.#routerLoaded = true;
      return { ok: true, clearedSlots };
    });
  }

  #buildTrialContext(snapshot: CombatSnapshot, triggerKind?: EncounterTriggerKind): Readonly<Record<string, PluginJson>> {
    return {
      foeKey: snapshot.composition.foeKey,
      countTier: snapshot.composition.countTier,
      enemyCount: snapshot.composition.count,
      hasRanged: snapshot.composition.hasRanged,
      hasExplosive: snapshot.composition.hasExplosive,
      isEnclosed: snapshot.terrain.isEnclosed,
      hasShield: snapshot.self.hasShield,
      weaponTier: snapshot.self.weaponTier,
      ...(triggerKind ? { triggerKind } : {}),
    };
  }

  async recordTrial(input: {
    readonly expId: string;
    readonly slot: CombatTacticSlot;
    readonly context: Readonly<Record<string, PluginJson>>;
    readonly outcome: ReflectionTrialOutcome;
    readonly damageTaken: number;
    readonly hpDelta: number;
    readonly durationMs: number;
    readonly kills?: number;
    readonly hitsLanded?: number;
    readonly attacksIssued?: number;
    readonly shieldBlocks?: number;
    readonly retreats?: number;
    readonly triggeredByOwner?: boolean;
    readonly timelineText: string;
  }): Promise<void> {
    const svc = this.#deps.getReflection?.();
    if (!svc) return;
    await this.syncBaselines();
    const payload: ReflectionTrialInput = {
      expId: input.expId,
      domain: MC_REFLECTION_DOMAIN,
      slot: input.slot,
      context: input.context,
      outcome: input.outcome,
      metrics: {
        damageTaken: Math.max(0, Number(input.damageTaken.toFixed(2))),
        hpDelta: Number(input.hpDelta.toFixed(2)),
        durationMs: Math.max(0, Math.round(input.durationMs)),
        ...(input.kills !== undefined ? { kills: input.kills } : {}),
        ...(input.hitsLanded !== undefined ? { hitsLanded: input.hitsLanded } : {}),
        ...(input.attacksIssued !== undefined ? { attacksIssued: input.attacksIssued } : {}),
        ...(input.shieldBlocks !== undefined ? { shieldBlocks: input.shieldBlocks } : {}),
        ...(input.retreats !== undefined ? { retreats: input.retreats } : {}),
        ...(input.triggeredByOwner !== undefined
          ? { triggeredByOwner: input.triggeredByOwner ? 1 : 0 }
          : {}),
      },
      // 完整留存过程轨迹，不做写入截断
      timelineText: input.timelineText,
      recordedAtMs: this.#now(),
    };
    try {
      await svc.recordTrial(this.#deps.entityId, payload);
    } catch {
      /* do not break live combat if trial logging fails */
    }
  }

  #resolveDefaultEngageBaseline(snap: CombatSnapshot, mode?: string): TacticRecord {
    const cleanMode = mode?.trim().toLowerCase() ?? '';
    const forceCharge = cleanMode === 'engage' || cleanMode === 'attack';
    const targetId =
      cleanMode === 'flee' || (!forceCharge && snap.self.weaponTier === 'unarmed')
        ? BASELINE_ENGAGE_FLEE_ID
        : BASELINE_ENGAGE_CHARGE_ID;
    return (
      this.#cachedTactics.get(targetId) ??
      createBuiltinBaselineTactics(this.#now()).find((b) => b.expId === targetId)!
    );
  }

  #resolveCombatEngageTactic(snap: CombatSnapshot, mode?: string): TacticRecord {
    const cleanMode = mode?.trim().toLowerCase() ?? '';
    if (cleanMode === 'flee') {
      return this.#resolveDefaultEngageBaseline(snap, 'flee');
    }
    const routed = resolvePartnerRoute(
      'combat_engage',
      this.#cachedRouter.routes.combat_engage,
      this.#cachedTactics,
      { snapshot: snap },
    );
    if (routed) return routed.tactic;
    return this.#resolveDefaultEngageBaseline(snap, mode);
  }

  /**
   * 运行 `combat_engage` 接敌策略（仅走伙伴已挂载的路由规则，未配置则安全 fallback 到默认近战/脱离基线）。
   */
  async executeCombatEngage(params: {
    readonly targetName?: string;
    readonly maxDistance?: number;
    readonly minHp?: number;
    readonly collectDrops?: boolean;
    readonly mode?: string;
    readonly tacticId?: string;
    readonly ignoreDanger?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<EngageTacticExecutionResult> {
    await this.reloadCache();
    await this.syncBaselines();

    const startTime = this.#now();
    const initialSnap = this.#deps.buildSnapshot({
      ...(params.maxDistance !== undefined ? { maxDistance: params.maxDistance } : {}),
      ...(params.targetName ? { targetName: params.targetName } : {}),
    });

    if (!initialSnap || initialSnap.enemies.length === 0) {
      return {
        ok: false,
        outcome: 'failure',
        expId: BASELINE_ENGAGE_CHARGE_ID,
        fallbackUsed: false,
        rerouteCount: 0,
        durationMs: 0,
        damageTaken: 0,
        hpDelta: 0,
        detail: '附近未发现可迎击的敌对生物',
      };
    }

    const startHp = initialSnap.self.health;
    const explicitTacticId = params.tacticId?.trim() ?? '';
    const cleanMode = params.mode?.trim().toLowerCase() ?? '';

    let curSnap: CombatSnapshot = initialSnap;
    let rerouteCount = 0;
    let fallbackUsed = false;
    let overallDamageTaken = 0;
    let attemptDamageTaken = 0;
    let prevSampleHp = startHp;
    const timeline: string[] = [
      `起手(${curSnap.composition.foeKey}/${curSnap.composition.count}): 武器=${curSnap.self.weaponTier}, 模式=${cleanMode || 'auto'}, HP=${startHp.toFixed(1)}`,
    ];

    const trackHpSample = (): number => {
      const hp = this.#deps.getBotHealth();
      if (typeof hp === 'number' && Number.isFinite(hp)) {
        if (hp < prevSampleHp) {
          const delta = prevSampleHp - hp;
          overallDamageTaken += delta;
          attemptDamageTaken += delta;
        }
        prevSampleHp = hp;
        return hp;
      }
      return prevSampleHp;
    };

    let selected: TacticRecord;
    if (explicitTacticId !== '') {
      const forced = this.#cachedTactics.get(explicitTacticId);
      if (!forced || forced.slot !== 'combat_engage' || forced.status === 'retired' || forced.status === 'crashed') {
        return {
          ok: false,
          outcome: 'failure',
          expId: explicitTacticId,
          fallbackUsed: false,
          rerouteCount: 0,
          durationMs: 0,
          damageTaken: 0,
          hpDelta: 0,
          detail: !forced
            ? `未找到主动迎敌战术 "${explicitTacticId}"`
            : `战术 "${forced.name}" 当前不可用于主动迎敌 (${forced.slot}/${forced.status})`,
        };
      }
      selected = forced;
    } else {
      selected = this.#resolveCombatEngageTactic(curSnap, cleanMode);
    }

    while (true) {
      const attemptStart = this.#now();
      const attemptStartHp = trackHpSample();
      attemptDamageTaken = 0;
      let attemptHits = 0;
      const attemptInitialHandles = new Set(curSnap.enemies.map((e) => e.handle));
      const trialCtx = {
        ...this.#buildTrialContext(curSnap),
        ...(cleanMode !== '' ? { mode: cleanMode } : {}),
      };
      const sigBefore = buildCompositionSignature(curSnap);
      let rerouteTarget: TacticRecord | null = null;

      const localAbort = new AbortController();
      const onCallerAbort = (): void => localAbort.abort(params.signal?.reason ?? 'caller-abort');
      params.signal?.addEventListener('abort', onCallerAbort, { once: true });

      const bridge = this.#deps.buildBridge({
        slot: 'combat_engage',
        ...(params.ignoreDanger === true ? { ignoreDanger: true } : {}),
        onCombatSnapshot: (snap) => {
          trackHpSample();
          if (
            explicitTacticId !== '' ||
            cleanMode === 'flee' ||
            snap.enemies.length === 0 ||
            rerouteCount >= 3 ||
            params.signal?.aborted
          ) {
            return;
          }
          const newSig = buildCompositionSignature(snap);
          if (newSig !== sigBefore) {
            const nextCand = this.#resolveCombatEngageTactic(snap, cleanMode);
            if (nextCand.expId !== selected.expId) {
              rerouteTarget = nextCand;
              curSnap = snap;
              localAbort.abort('composition-changed');
            }
          }
        },
        onHitRecorded: () => {
          attemptHits += 1;
        },
      });

      const runRes = await this.#pool.run(selected.code, bridge, {
        entrypoint: 'engage',
        arg: {
          targetName: params.targetName ?? '',
          maxDistance: params.maxDistance ?? 24,
          minHp: params.minHp ?? 0,
          collectDrops: params.collectDrops !== false,
          mode: params.mode ?? '',
        },
        timeoutMs: 45_000,
        signal: localAbort.signal,
        ...(this.#deps.maxScriptBytes !== undefined && this.#deps.maxScriptBytes > 0
          ? { maxScriptBytes: this.#deps.maxScriptBytes }
          : {}),
      });

      params.signal?.removeEventListener('abort', onCallerAbort);
      const endHp = trackHpSample();
      const attemptDur = Math.max(0, this.#now() - attemptStart);

      // 战中组合改变，无缝切换新匹配战术（新战术下一轮重计单段起始指标）
      if (rerouteTarget !== null && !params.signal?.aborted) {
        rerouteCount += 1;
        timeline.push(`${selected.name}(${attemptDur}ms)->组合变化重选${(rerouteTarget as TacticRecord).name}`);
        selected = rerouteTarget;
        continue;
      }

      if (params.signal?.aborted || runRes.status === 'aborted') {
        return {
          ok: false,
          outcome: 'aborted',
          expId: selected.expId,
          fallbackUsed,
          rerouteCount,
          durationMs: Math.max(0, this.#now() - startTime),
          damageTaken: overallDamageTaken,
          hpDelta: endHp - startHp,
        };
      }

      // 崩溃、超时或静态校验失败 -> 写入单次异常记录；可回退时切基线重试，否则直接结束防止双记账
      if (
        runRes.status === 'crashed' ||
        runRes.status === 'timeout' ||
        runRes.status === 'validation-failed'
      ) {
        const failNow = this.#now();
        timeline.push(`${selected.name} ${runRes.status}: ${runRes.error ?? 'unknown'}`);
        if (runRes.status !== 'timeout' && selected.status !== 'baseline') {
          const crashedRecord: TacticRecord = { ...selected, status: 'crashed', updatedAtMs: failNow };
          this.#cachedTactics.set(crashedRecord.expId, crashedRecord);
          await this.#store.updateStatus(this.#deps.entityId, selected.expId, 'crashed', failNow);
        }
        await this.recordTrial({
          expId: selected.expId,
          slot: 'combat_engage',
          context: trialCtx,
          outcome: runRes.status === 'timeout' ? 'timeout' : 'crashed',
          damageTaken: attemptDamageTaken,
          hpDelta: endHp - attemptStartHp,
          durationMs: attemptDur,
          hitsLanded: attemptHits,
          timelineText: timeline.join(' | '),
        });
        if (selected.status !== 'baseline') {
          if (runRes.status !== 'timeout') {
            await this.#unmountAutoTrialOnRollback(selected, '脚本运行异常崩溃，已自动回退默认打法');
          } else {
            await this.#trackAutoTrialOutcome(selected, 'timeout');
          }
        }

        const baseline = this.#resolveDefaultEngageBaseline(curSnap, cleanMode);
        if (selected.expId !== baseline.expId && !fallbackUsed) {
          curSnap =
            this.#deps.buildSnapshot({
              ...(params.maxDistance !== undefined ? { maxDistance: params.maxDistance } : {}),
              ...(params.targetName ? { targetName: params.targetName } : {}),
            }) ?? curSnap;
          fallbackUsed = true;
          selected = baseline;
          continue;
        }

        const died = endHp <= 0;
        return {
          ok: false,
          outcome: died ? 'died' : 'failure',
          expId: selected.expId,
          fallbackUsed,
          rerouteCount,
          durationMs: Math.max(0, this.#now() - startTime),
          damageTaken: overallDamageTaken,
          hpDelta: endHp - startHp,
          detail: runRes.error ?? `Tactic ${runRes.status}`,
        };
      }

      // 正常结束：按当前战术评估窗口结算击杀与客观战绩
      const afterSnap = this.#deps.buildSnapshot({
        ...(params.maxDistance !== undefined ? { maxDistance: params.maxDistance } : {}),
        ...(params.targetName ? { targetName: params.targetName } : {}),
      });
      const finalHp = trackHpSample();
      const survivingHandles = new Set((afterSnap?.enemies ?? []).map((e) => e.handle));
      let goneCount = 0;
      for (const h of attemptInitialHandles) {
        if (!survivingHandles.has(h)) goneCount += 1;
      }
      const kills = attemptHits > 0 ? goneCount : 0;
      const died = finalHp <= 0;
      const outJson =
        runRes.output && typeof runRes.output === 'object' && !Array.isArray(runRes.output)
          ? (runRes.output as Record<string, unknown>)
          : {};
      const scriptFailed = outJson['ok'] === false || outJson['outcome'] === 'failure';
      const outcome: ReflectionTrialOutcome = died
        ? 'died'
        : scriptFailed
          ? 'failure'
          : (afterSnap?.enemies.length ?? 0) === 0 || outJson['outcome'] === 'success'
            ? 'success'
            : 'partial';

      timeline.push(
        `${selected.name}:${outcome}, hits=${attemptHits}, kills=${kills}, dmg=${attemptDamageTaken.toFixed(1)}`,
      );
      await this.recordTrial({
        expId: selected.expId,
        slot: 'combat_engage',
        context: trialCtx,
        outcome,
        damageTaken: attemptDamageTaken,
        hpDelta: finalHp - attemptStartHp,
        durationMs: Math.max(0, this.#now() - attemptStart),
        kills,
        hitsLanded: attemptHits,
        timelineText: timeline.join(' | '),
      });
      await this.#trackAutoTrialOutcome(selected, outcome);

      return {
        ok: outcome === 'success' || outcome === 'partial',
        outcome,
        expId: selected.expId,
        fallbackUsed,
        rerouteCount,
        durationMs: Math.max(0, this.#now() - startTime),
        damageTaken: overallDamageTaken,
        hpDelta: finalHp - startHp,
      };
    }
  }

  /**
   * 尝试执行 `combat_assist`（accompany/gather/standby 日常自卫与护主反击）伙伴配置战术。
   * 仅当伙伴显式挂载了匹配当前战况的 `combat_assist` 规则时热沙箱执行；
   * 若未配置、或脚本异常/超时，则返回 `{ handled: false, ... }` 交回 CombatCoordinator 默认反击循环兜底。
   */
  async tryRunCombatAssist(input: {
    readonly maxDurationMs: number;
    readonly ownerName?: string;
    readonly triggeredByOwner: boolean;
    readonly initialTargetHandle?: string | null;
    readonly signal?: AbortSignal;
  }): Promise<CombatAssistTacticOutcome> {
    await this.#ensureRouterAndCacheLoaded();

    const snap = this.#deps.buildSnapshot({ maxDistance: 20 });
    const baseCtx: Record<string, PluginJson> = snap
      ? {
          ...this.#buildTrialContext(snap),
          triggeredByOwner: input.triggeredByOwner,
        }
      : {
          triggeredByOwner: input.triggeredByOwner,
        };

    if (!snap) {
      return {
        handled: false,
        fallbackFromCrash: false,
        baselineExpId: BASELINE_ASSIST_DEFAULT_ID,
        context: baseCtx,
        snapshot: null,
      };
    }

    const routed = resolvePartnerRoute(
      'combat_assist',
      this.#cachedRouter.routes.combat_assist,
      this.#cachedTactics,
      { snapshot: snap },
    );
    if (!routed) {
      return {
        handled: false,
        fallbackFromCrash: false,
        baselineExpId: BASELINE_ASSIST_DEFAULT_ID,
        context: baseCtx,
        snapshot: snap,
      };
    }

    const selected = routed.tactic;
    if (selected.status === 'baseline' || selected.expId === BASELINE_ASSIST_DEFAULT_ID) {
      return {
        handled: false,
        fallbackFromCrash: false,
        baselineExpId: BASELINE_ASSIST_DEFAULT_ID,
        context: baseCtx,
        snapshot: snap,
      };
    }
    const startHp = snap.self.health;
    let prevSampleHp = startHp;
    let damageTaken = 0;
    let attacksIssued = 0;
    let shieldBlocks = 0;
    let retreats = 0;
    const timeline: string[] = [
      `起手(${selected.name}): 敌=${snap.composition.foeKey}(${snap.composition.count}), 护主=${input.triggeredByOwner ? '是' : '否'}, HP=${startHp.toFixed(1)}`,
    ];

    const trackHpSample = (): number => {
      const hp = this.#deps.getBotHealth();
      if (typeof hp === 'number' && Number.isFinite(hp)) {
        if (hp < prevSampleHp) {
          damageTaken += prevSampleHp - hp;
        }
        prevSampleHp = hp;
        return hp;
      }
      return prevSampleHp;
    };

    const bridge = this.#deps.buildBridge({
      slot: 'combat_assist',
      onCombatSnapshot: () => {
        trackHpSample();
      },
      onHitRecorded: () => {
        attacksIssued += 1;
        timeline.push(`攻击#${attacksIssued}`);
      },
      onShieldBlocked: () => {
        shieldBlocks += 1;
        timeline.push(`举盾格挡#${shieldBlocks}`);
      },
      onRetreatRecorded: () => {
        retreats += 1;
        timeline.push(`拉开避让#${retreats}`);
      },
    });

    const timeoutMs = Math.max(500, Math.min(10_000, Math.round(input.maxDurationMs)));
    const t0 = this.#now();
    const runRes = await this.#pool.run(selected.code, bridge, {
      entrypoint: 'assist',
      arg: {
        maxDurationMs: timeoutMs,
        ...(input.ownerName !== undefined ? { ownerName: input.ownerName } : {}),
        triggeredByOwner: input.triggeredByOwner,
        initialTargetHandle: input.initialTargetHandle ?? null,
        snapshot: snap,
      },
      timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(this.#deps.maxScriptBytes !== undefined && this.#deps.maxScriptBytes > 0
        ? { maxScriptBytes: this.#deps.maxScriptBytes }
        : {}),
    });
    const durationMs = Math.max(0, this.#now() - t0);
    const endHp = trackHpSample();
    const hpDelta = endHp - startHp;

    if (input.signal?.aborted || runRes.status === 'aborted') {
      timeline.push(`外部中断退出: dur=${durationMs}ms, atk=${attacksIssued}, blk=${shieldBlocks}, ret=${retreats}, dmg=${damageTaken.toFixed(1)}`);
      if (attacksIssued > 0 || shieldBlocks > 0 || retreats > 0 || damageTaken > 0 || endHp <= 0) {
        await this.recordTrial({
          expId: selected.expId,
          slot: 'combat_assist',
          context: baseCtx,
          outcome: endHp <= 0 ? 'died' : 'failure',
          damageTaken,
          hpDelta,
          durationMs,
          attacksIssued,
          shieldBlocks,
          retreats,
          triggeredByOwner: input.triggeredByOwner,
          timelineText: timeline.join(' | '),
        });
      }
      return {
        handled: true,
        expId: selected.expId,
        tacticName: selected.name,
        result: {
          ok: false,
          outcome: 'interrupted',
          reason: typeof input.signal?.reason === 'string'
            ? input.signal.reason
            : input.signal?.reason instanceof Error
              ? input.signal.reason.message
              : 'interrupted',
          attacksIssued,
          shieldBlocks,
          retreats,
        },
        durationMs,
      };
    }

    if (runRes.status === 'crashed' || runRes.status === 'timeout' || runRes.status === 'validation-failed') {
      const failNow = this.#now();
      if (runRes.status !== 'timeout') {
        const crashedRecord: TacticRecord = { ...selected, status: 'crashed', updatedAtMs: failNow };
        this.#cachedTactics.set(crashedRecord.expId, crashedRecord);
        await this.#store.updateStatus(this.#deps.entityId, selected.expId, 'crashed', failNow);
      }
      timeline.push(`异常回退默认(${runRes.status}): ${runRes.error ?? 'unknown'}, dmg=${damageTaken.toFixed(1)}`);
      await this.recordTrial({
        expId: selected.expId,
        slot: 'combat_assist',
        context: baseCtx,
        outcome: runRes.status === 'timeout' ? 'timeout' : 'crashed',
        damageTaken,
        hpDelta,
        durationMs,
        attacksIssued,
        shieldBlocks,
        retreats,
        triggeredByOwner: input.triggeredByOwner,
        timelineText: timeline.join(' | '),
      });
      if (runRes.status !== 'timeout') {
        await this.#unmountAutoTrialOnRollback(selected, '脚本运行异常崩溃，已自动回退默认打法');
      } else {
        await this.#trackAutoTrialOutcome(selected, 'timeout');
      }
      return {
        handled: false,
        fallbackFromCrash: true,
        fallbackReason: runRes.status,
        baselineExpId: BASELINE_ASSIST_DEFAULT_ID,
        context: baseCtx,
        snapshot: this.#deps.buildSnapshot({ maxDistance: 20 }),
      };
    }

    const died = endHp <= 0;
    const outObj =
      runRes.output && typeof runRes.output === 'object' && !Array.isArray(runRes.output)
        ? (runRes.output as Record<string, unknown>)
        : {};
    const outOutcome = typeof outObj['outcome'] === 'string' ? outObj['outcome'] : '';
    const scriptFailed = outObj['ok'] === false || outOutcome === 'failure';
    const trialOutcome: ReflectionTrialOutcome = died
      ? 'died'
      : scriptFailed
        ? 'failure'
        : outOutcome === 'partial'
          ? 'partial'
          : 'success';
    const resultOutcome: 'engaged' | 'retreat' | 'noop' =
      outOutcome === 'retreat' || (retreats > 0 && attacksIssued === 0)
        ? 'retreat'
        : outOutcome === 'noop' && attacksIssued === 0 && retreats === 0 && shieldBlocks === 0
          ? 'noop'
          : 'engaged';

    timeline.push(
      `收尾(${trialOutcome}): atk=${attacksIssued}, blk=${shieldBlocks}, ret=${retreats}, dmg=${damageTaken.toFixed(1)}, hpΔ=${hpDelta.toFixed(1)}`,
    );
    await this.recordTrial({
      expId: selected.expId,
      slot: 'combat_assist',
      context: baseCtx,
      outcome: trialOutcome,
      damageTaken,
      hpDelta,
      durationMs,
      attacksIssued,
      shieldBlocks,
      retreats,
      triggeredByOwner: input.triggeredByOwner,
      timelineText: timeline.join(' | '),
    });
    await this.#trackAutoTrialOutcome(selected, trialOutcome);

    return {
      handled: true,
      expId: selected.expId,
      tacticName: selected.name,
      result: {
        ok: !died && !scriptFailed,
        outcome: resultOutcome,
        ...(typeof outObj['reason'] === 'string' ? { reason: outObj['reason'] } : {}),
        attacksIssued,
        shieldBlocks,
        retreats,
      },
      durationMs,
    };
  }

  /**
   * 尝试执行 `encounter_reaction` 遇怪第一反应战术。
   * 仅当伙伴已挂载匹配规则时接管热沙箱执行；未设置或异常回退则返回 `handled: false` 交回默认物理反射通道。
   */
  async tryRunEncounterReaction(input: {
    readonly triggerKind: EncounterTriggerKind;
    readonly signal?: AbortSignal;
    readonly onBeforeCustomExecute?: () => Promise<boolean | void>;
  }): Promise<EncounterReactionOutcome> {
    const snap = this.#deps.buildSnapshot({ maxDistance: 20 });
    if (!snap) {
      return {
        handled: false,
        baselineExpId: BASELINE_ENCOUNTER_STEP_BACK_ID,
        context: { triggerKind: input.triggerKind },
      };
    }

    await this.#ensureRouterAndCacheLoaded();

    const routed = resolvePartnerRoute(
      'encounter_reaction',
      this.#cachedRouter.routes.encounter_reaction,
      this.#cachedTactics,
      {
        snapshot: snap,
        triggerKind: input.triggerKind,
      },
    );
    const trialCtx = this.#buildTrialContext(snap, input.triggerKind);

    if (!routed) {
      return {
        handled: false,
        baselineExpId: BASELINE_ENCOUNTER_STEP_BACK_ID,
        context: trialCtx,
      };
    }
    const selected = routed.tactic;

    if (input.onBeforeCustomExecute) {
      const proceed = await input.onBeforeCustomExecute();
      if (proceed === false) {
        return {
          handled: false,
          baselineExpId: BASELINE_ENCOUNTER_STEP_BACK_ID,
          context: trialCtx,
        };
      }
    }

    const startHp = snap.self.health;
    const t0 = this.#now();
    const bridge = this.#deps.buildBridge({ slot: 'encounter_reaction' });
    const res = await this.#pool.run(selected.code, bridge, {
      entrypoint: 'react',
      arg: snap,
      timeoutMs: 1_500,
      ...(input.signal ? { signal: input.signal } : {}),
      maxRpcCount: 60,
      ...(this.#deps.maxScriptBytes !== undefined && this.#deps.maxScriptBytes > 0
        ? { maxScriptBytes: this.#deps.maxScriptBytes }
        : {}),
    });
    const durationMs = Math.max(0, this.#now() - t0);
    const endHp = this.#deps.getBotHealth() ?? startHp;
    const dmg = Math.max(0, startHp - endHp);

    if (input.signal?.aborted || res.status === 'aborted') {
      return {
        handled: false,
        baselineExpId: BASELINE_ENCOUNTER_STEP_BACK_ID,
        context: trialCtx,
      };
    }

    if (res.status === 'crashed' || res.status === 'timeout' || res.status === 'validation-failed') {
      const failNow = this.#now();
      if (res.status !== 'timeout' && selected.status !== 'baseline') {
        const crashedRecord: TacticRecord = { ...selected, status: 'crashed', updatedAtMs: failNow };
        this.#cachedTactics.set(crashedRecord.expId, crashedRecord);
        await this.#store.updateStatus(this.#deps.entityId, selected.expId, 'crashed', failNow);
      }
      await this.recordTrial({
        expId: selected.expId,
        slot: 'encounter_reaction',
        context: trialCtx,
        outcome: res.status === 'timeout' ? 'timeout' : 'crashed',
        damageTaken: dmg,
        hpDelta: endHp - startHp,
        durationMs,
        timelineText: `${selected.name} ${res.status}: ${res.error ?? 'unknown'}`,
      });
      if (selected.status !== 'baseline') {
        if (res.status !== 'timeout') {
          await this.#unmountAutoTrialOnRollback(selected, '脚本运行异常崩溃，已自动回退默认打法');
        } else {
          await this.#trackAutoTrialOutcome(selected, 'timeout');
        }
      }
      return {
        handled: false,
        baselineExpId: BASELINE_ENCOUNTER_STEP_BACK_ID,
        context: trialCtx,
      };
    }

    const died = endHp <= 0;
    const outcome: ReflectionTrialOutcome = died ? 'died' : res.ok ? 'success' : 'failure';
    await this.recordTrial({
      expId: selected.expId,
      slot: 'encounter_reaction',
      context: trialCtx,
      outcome,
      damageTaken: dmg,
      hpDelta: endHp - startHp,
      durationMs,
      timelineText: `${selected.name} (${input.triggerKind}): ${outcome}, dmg=${dmg.toFixed(1)}`,
    });
    await this.#trackAutoTrialOutcome(selected, outcome);

    return {
      handled: true,
      expId: selected.expId,
      tacticName: selected.name,
      ok: res.ok && !died,
      fallbackUsed: false,
      durationMs,
    };
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#unsubChange?.();
    this.#unsubChange = null;
    const pools = [this.#pool, ...this.#activeSmokePools];
    this.#activeSmokePools.clear();
    await Promise.all(pools.map((p) => p.dispose()));
  }
}
