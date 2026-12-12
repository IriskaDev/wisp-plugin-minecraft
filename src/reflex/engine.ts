/**
 * 毫秒级本地反射决策引擎。
 *
 * 优先级：P0 急停 > P1 反射 > P2 行动脚本 > P3 空闲。
 *
 * 硬不变量：
 *   1. **P0 急停绝对优先**：`setHalted(true)` 后一切信号返回 `suppressed: halted`；
 *   2. **episode 锁存与复位**：持续威胁在同一 episode 内只触发一次，直到收到 `threatActive: false`
 *      并度过 `exitHoldMs` 与冷却期；一次性事件（`oneShot: true`，如受伤）在 fire 后立即关闭 episode，
 *      使后续独立受击可在冷却过后再次响应；
 *   3. **`unknown` / `player` / `knownAlly` 永不触发攻击候选**；
 *   4. **安全候选（`l1Candidate` / `fallback`）不含世界变更**；
 *   5. **重触发令牌桶采用惰性时钟初始化**：兼容逻辑单测时钟与实时时钟，先补令牌再判定。
 */

import type { Json } from '../primitives/types.js';
import type {
  DecisionDefaultAction,
  Episode,
  ReflexCandidate,
  ReflexChannel,
  ReflexDecision,
  ReflexFeasibilityResult,
  ReflexPolicy,
  ReflexSignal,
  ReflexSourceClass,
} from './types.js';

/** 反射引擎选项。 */
export interface ReflexEngineOptions {
  readonly channels: readonly ReflexChannel[];
  readonly candidates: Readonly<Record<string, ReflexCandidate>>;
  readonly checkFeasibility?: (candidate: ReflexCandidate, signal: ReflexSignal) => ReflexFeasibilityResult;
  readonly hasWorldMutation?: (candidateId: string) => boolean;
}

interface ChannelRuntime {
  readonly channel: ReflexChannel;
  lastFiredAt: number | null;
  episode: Episode | null;
  rearmTokens: number;
  lastRefillAt: number | null;
  threatClearedAt: number | null;
}

/** 保护阈值。 */
export const REFLEX_LIMITS = {
  rearmPerSecond: 2,
  rearmBurst: 1,
  afterReflexDeadlineMs: 5000,
  afterReflexHardCapMs: 10_000,
} as const;

const NON_ATTACK_SOURCES: ReadonlySet<ReflexSourceClass> = new Set([
  'player',
  'knownAlly',
  'unknown',
]);

/**
 * 单实体反射引擎（纯粹状态机，不直接执行副作用动作）。
 */
export class ReflexEngine {
  readonly #runtimes = new Map<string, ChannelRuntime>();
  readonly #options: ReflexEngineOptions;
  readonly #policy: { value: ReflexPolicy | null } = { value: null };
  readonly #halted: { value: boolean } = { value: false };
  #episodeCounter = 0;

  constructor(options: ReflexEngineOptions) {
    this.#options = options;
    for (const ch of options.channels) {
      this.#runtimes.set(ch.id, {
        channel: ch,
        lastFiredAt: null,
        episode: null,
        rearmTokens: REFLEX_LIMITS.rearmBurst,
        lastRefillAt: null,
        threatClearedAt: null,
      });
    }
  }

  /** 更新生效政策；禁用某通道时立即清理旧 episode，防止重新启用后残留卡死。 */
  setPolicy(policy: ReflexPolicy | null): void {
    this.#policy.value = policy;
    if (policy === null) return;
    const now = Date.now();
    for (const [channelId, runtime] of this.#runtimes) {
      const chPol = policy.channels[channelId];
      if (chPol !== undefined && !chPol.enabled) {
        if (runtime.episode !== null) {
          runtime.episode.active = false;
          runtime.episode.endedAt = now;
          runtime.episode = null;
        }
        runtime.threatClearedAt = null;
      }
    }
  }

  /** 同步急停状态（P0 最高优先）。 */
  setHalted(halted: boolean): void {
    this.#halted.value = halted;
  }

  /** 是否处于急停抑制中。 */
  get halted(): boolean {
    return this.#halted.value;
  }

  /** 评估一条反射信号，返回 `fire` / `none` / `suppressed`。 */
  observe(signal: ReflexSignal, now = Date.now()): ReflexDecision {
    // P0：急停最高
    if (this.#halted.value) {
      return { kind: 'suppressed', reason: 'halted', episodeId: null };
    }

    const runtime = this.#runtimes.get(signal.channelId);
    if (runtime === undefined) {
      return { kind: 'none', reason: `未知通道：${signal.channelId}` };
    }

    const { channel } = runtime;

    if (!channel.sourceClasses.includes(signal.sourceClass)) {
      return {
        kind: 'none',
        reason: `来源 ${signal.sourceClass} 不在通道 ${channel.id} 的声明范围内`,
      };
    }

    if (
      signal.triggerEvent !== undefined &&
      channel.triggers.length > 0 &&
      !channel.triggers.some((t) => t.event === signal.triggerEvent)
    ) {
      return {
        kind: 'none',
        reason: `触发事件 ${signal.triggerEvent} 不在通道 ${channel.id} 的声明范围内`,
      };
    }

    const policy = this.#policy.value;
    const channelPolicy = policy?.channels[channel.id];
    if (channelPolicy !== undefined && !channelPolicy.enabled) {
      if (runtime.episode !== null) {
        runtime.episode.active = false;
        runtime.episode.endedAt = now;
        runtime.episode = null;
        runtime.threatClearedAt = null;
      }
      return { kind: 'none', reason: `通道 ${channel.id} 已被政策禁用` };
    }

    // ---- episode 管理 ----
    if (!signal.threatActive) {
      if (runtime.episode !== null) {
        runtime.episode.active = false;
        runtime.episode.endedAt = now;
        runtime.episode = null;
        runtime.threatClearedAt = now;
      } else if (runtime.lastFiredAt !== null && runtime.threatClearedAt === null) {
        runtime.threatClearedAt = now;
      }
      return { kind: 'none', reason: 'threat-inactive' };
    }

    if (runtime.episode === null) {
      this.#episodeCounter += 1;
      runtime.episode = {
        episodeId: `ep-${this.#episodeCounter}`,
        channelId: channel.id,
        sourceClass: signal.sourceClass,
        sourceHandle: signal.sourceHandle,
        startedAt: now,
        active: true,
        fired: false,
        firedCandidateId: null,
        endedAt: null,
      };
    }

    const episode = runtime.episode;

    if (episode.fired) {
      return { kind: 'suppressed', reason: 'episode-already-fired', episodeId: episode.episodeId };
    }

    if (runtime.threatClearedAt !== null) {
      const sinceCleared = now - runtime.threatClearedAt;
      if (sinceCleared < channel.exitHoldMs) {
        return {
          kind: 'suppressed',
          reason: `退出保持中（还需 ${channel.exitHoldMs - sinceCleared}ms）`,
          episodeId: episode.episodeId,
        };
      }
    }

    if (runtime.lastFiredAt !== null) {
      const elapsed = now - runtime.lastFiredAt;
      if (elapsed < channel.cooldownMs) {
        return {
          kind: 'suppressed',
          reason: `冷却中（还需 ${channel.cooldownMs - elapsed}ms）`,
          episodeId: episode.episodeId,
        };
      }
    }

    // 先补令牌再判定
    this.#refillRearm(runtime, now);
    if (runtime.rearmTokens < 1) {
      return { kind: 'suppressed', reason: 'rearm-bucket-empty', episodeId: episode.episodeId };
    }

    // ---- 候选选择 ----
    const candidateId = this.#selectCandidate(channel, signal, channelPolicy?.prefer ?? []);
    if (candidateId === null) {
      return { kind: 'none', reason: 'no-eligible-candidate' };
    }

    const candidate = this.#options.candidates[candidateId];
    if (candidate === undefined) {
      return { kind: 'none', reason: `候选未声明：${candidateId}` };
    }

    const isSafetyCandidate = channel.l1Candidate === candidateId || channel.fallback === candidateId;
    if (
      isSafetyCandidate &&
      (candidate.effect === 'world-mutation' || this.#options.hasWorldMutation?.(candidateId) === true)
    ) {
      return {
        kind: 'none',
        reason: `安全候选 ${candidateId} 含世界变更，不得用于 l1/fallback`,
      };
    }

    // 攻击候选双重底线：高风险来源永不攻击 + 需政策显式放行
    const isAttack = channel.attackCandidates.includes(candidateId);
    if (isAttack) {
      if (NON_ATTACK_SOURCES.has(signal.sourceClass)) {
        return {
          kind: 'none',
          reason: `来源 ${signal.sourceClass} 严禁触发攻击候选 ${candidateId}`,
        };
      }
      if (channelPolicy?.allowAttack !== true) {
        return { kind: 'none', reason: `攻击候选 ${candidateId} 未被政策允许` };
      }
    }

    if (this.#options.checkFeasibility !== undefined) {
      const feas = this.#options.checkFeasibility(candidate, signal);
      if (!feas.feasible) {
        return { kind: 'none', reason: `不可行：${feas.reason ?? 'unknown'}` };
      }
    }

    // ---- 触发 ----
    episode.fired = true;
    episode.firedCandidateId = candidateId;
    runtime.lastFiredAt = now;
    runtime.rearmTokens -= 1;
    runtime.threatClearedAt = null;

    // 一次性事件（受伤等）：触发即结束 episode，使后续独立受击在冷却后可再次触发
    if (signal.oneShot === true) {
      episode.active = false;
      episode.endedAt = now;
      runtime.episode = null;
    }

    return {
      kind: 'fire',
      channel,
      candidate,
      episode,
      input: this.#bindInput(candidate, signal),
    };
  }

  activeEpisode(channelId: string): Episode | null {
    return this.#runtimes.get(channelId)?.episode ?? null;
  }

  activeEpisodes(): readonly Episode[] {
    return [...this.#runtimes.values()].map((r) => r.episode).filter((e) => e !== null);
  }

  afterReflexPlan(): { readonly deadlineMs: number; readonly defaultAction: DecisionDefaultAction } {
    const policy = this.#policy.value;
    const deadlineMs = policy?.afterReflex.deadlineMs ?? REFLEX_LIMITS.afterReflexDeadlineMs;
    return {
      deadlineMs: Math.min(deadlineMs, REFLEX_LIMITS.afterReflexHardCapMs),
      defaultAction: policy?.afterReflex.defaultAction ?? 'replan',
    };
  }

  afterReflexHold(): 'guard' | 'retreat' | 'none' {
    return this.#policy.value?.afterReflex.hold ?? 'none';
  }

  clearEpisodes(options?: { readonly resetCooldowns?: boolean }): void {
    const resetCooldowns = options?.resetCooldowns === true;
    for (const r of this.#runtimes.values()) {
      r.episode = null;
      if (resetCooldowns) {
        r.lastFiredAt = null;
        r.threatClearedAt = null;
        r.rearmTokens = REFLEX_LIMITS.rearmBurst;
        r.lastRefillAt = null;
      }
    }
  }

  channelStates(): readonly {
    readonly channelId: string;
    readonly hasActiveEpisode: boolean;
    readonly episodeFired: boolean;
    readonly lastFiredAt: number | null;
  }[] {
    return [...this.#runtimes.values()].map((r) => ({
      channelId: r.channel.id,
      hasActiveEpisode: r.episode !== null,
      episodeFired: r.episode?.fired ?? false,
      lastFiredAt: r.lastFiredAt,
    }));
  }

  #refillRearm(runtime: ChannelRuntime, now: number): void {
    if (runtime.lastRefillAt === null) {
      runtime.lastRefillAt = now;
      return;
    }
    const elapsed = now - runtime.lastRefillAt;
    if (elapsed <= 0) return;
    runtime.rearmTokens = Math.min(
      REFLEX_LIMITS.rearmBurst,
      runtime.rearmTokens + (elapsed / 1000) * REFLEX_LIMITS.rearmPerSecond,
    );
    runtime.lastRefillAt = now;
  }

  #selectCandidate(
    channel: ReflexChannel,
    _signal: ReflexSignal,
    prefer: readonly string[],
  ): string | null {
    for (const id of prefer) {
      if (channel.candidates.includes(id)) return id;
    }
    if (channel.l1Candidate !== null && channel.candidates.includes(channel.l1Candidate)) {
      return channel.l1Candidate;
    }
    if (channel.candidates.includes(channel.fallback)) {
      return channel.fallback;
    }
    return null;
  }

  #bindInput(candidate: ReflexCandidate, signal: ReflexSignal): Json {
    const out: Record<string, Json> = {};
    for (const [key, binding] of Object.entries(candidate.inputBindings)) {
      if ('literal' in binding) {
        out[key] = binding.literal;
        continue;
      }
      const value = readSignalPointer(binding.signalPointer, signal);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
}

/** 从信号中按 `signal.*` 或 `facts.*` 路径取值（支持嵌套点号路径）。 */
export function readSignalPointer(pointer: string, signal: ReflexSignal): Json | undefined {
  if (pointer === 'signal.sourceClass') return signal.sourceClass;
  if (pointer === 'signal.sourceHandle') return signal.sourceHandle;
  if (pointer === 'signal.channelId') return signal.channelId;
  if (pointer === 'signal.threatActive') return signal.threatActive;
  if (pointer === 'signal.eventId') return signal.eventId;

  if (pointer.startsWith('facts.')) {
    const path = pointer.slice('facts.'.length).split('.');
    let cur: unknown = signal.facts;
    for (const seg of path) {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
    return cur as Json | undefined;
  }

  return undefined;
}

/** 仅明确为 `hostileMob` 才算敌对；`unknown` 永不推断为敌对。 */
export function isHostileClass(sourceClass: ReflexSourceClass): boolean {
  return sourceClass === 'hostileMob';
}

/** 保守的来源分类：拿不准一律返回 `unknown`。 */
export function classifySource(input: {
  readonly isKnownHostileMob: boolean;
  readonly isPlayer: boolean;
  readonly isKnownAlly: boolean;
}): ReflexSourceClass {
  if (input.isKnownAlly) return 'knownAlly';
  if (input.isPlayer) return 'player';
  if (input.isKnownHostileMob) return 'hostileMob';
  return 'unknown';
}
