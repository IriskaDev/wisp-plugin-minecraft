/**
 * MC 毫秒级反射子系统核心类型定义。
 */

import type { EffectKind, Json, JsonSchema, PrimitiveResult } from '../primitives/types.js';

/** 反射来源分类。`unknown` 永远不得默认推断为 `hostileMob`。 */
export type ReflexSourceClass = 'hostileMob' | 'player' | 'knownAlly' | 'unknown';

/** 反射结束后的默认去向。 */
export type DecisionDefaultAction = 'resume' | 'cancel' | 'replan';

/** 反射信号。 */
export interface ReflexSignal {
  readonly eventId: string;
  readonly observedAt: string;
  readonly sourceClass: ReflexSourceClass;
  readonly sourceHandle: string | null;
  readonly channelId: string;
  /** 可选触发事件名；提供时 `ReflexEngine` 会校对通道声明的 `triggers`。 */
  readonly triggerEvent?: string;
  readonly threatActive: boolean;
  readonly facts: Json;
  /**
   * 一次性事件标记（如受伤）：fire 后立即结束 episode，
   * 使后续独立受击可在冷却过后再次触发，而不被 `episode-already-fired` 永久压制。
   */
  readonly oneShot?: boolean;
}

/** 反射触发器描述。 */
export interface ReflexTrigger {
  readonly event: string;
  readonly signalPointer?: string;
  readonly equals?: Json;
}

/** 反射入参绑定（常量字面量或信号指针）。 */
export type SignalBinding =
  | { readonly signalPointer: string }
  | { readonly literal: Json };

/** 反射候选声明。 */
export interface ReflexCandidate {
  readonly id: string;
  readonly target:
    | { readonly kind: 'action'; readonly actionId: string }
    | { readonly kind: 'behavior'; readonly behaviorName: string };
  readonly inputSchema: JsonSchema;
  readonly inputBindings: Readonly<Record<string, SignalBinding>>;
  readonly effect: EffectKind;
  readonly resources: readonly string[];
  readonly maxDurationMs: number;
  readonly feasibility: {
    readonly actionId: string;
    readonly timeoutMs: number;
    /** 探针专属入参绑定；未声明时跳过探针，绝不拿候选动作参数去盲跑探针。 */
    readonly inputBindings?: Readonly<Record<string, SignalBinding>>;
  };
}

/** 同步可行性判定结果。 */
export interface ReflexFeasibilityResult {
  readonly feasible: boolean;
  readonly reason: string | null;
  readonly facts: Json;
}

/** 反射通道声明。 */
export interface ReflexChannel {
  readonly id: string;
  readonly type: 'avoidance' | 'encounter';
  readonly sourceClasses: readonly ReflexSourceClass[];
  readonly priority: number;
  readonly triggers: readonly ReflexTrigger[];
  readonly candidates: readonly string[];
  readonly attackCandidates: readonly string[];
  readonly l1Candidate: string | null;
  readonly fallback: string;
  readonly maxDurationMs: number;
  readonly cooldownMs: number;
  readonly exitHoldMs: number;
}

/** 单通道反射政策。 */
export interface ReflexChannelPolicy {
  readonly enabled: boolean;
  readonly prefer: readonly string[];
  readonly allowAttack: boolean;
  readonly priority?: number;
}

/** 实体反射政策。 */
export interface ReflexPolicy {
  readonly channels: Readonly<Record<string, ReflexChannelPolicy>>;
  readonly afterReflex: {
    readonly hold: 'guard' | 'retreat' | 'none';
    readonly deadlineMs: number;
    readonly defaultAction: DecisionDefaultAction;
  };
}

/** 政策更新回复。 */
export type ReflexPolicyUpdateResult =
  | { readonly ok: true; readonly policyRevision: string }
  | {
      readonly ok: false;
      readonly reason: 'cas-conflict' | 'unsupported' | 'invalid-policy';
      readonly currentRevision: string | null;
      readonly detail: string;
      readonly unsupported: readonly string[];
    };

/** 一个 episode（一次持续危险事件）。 */
export interface Episode {
  readonly episodeId: string;
  readonly channelId: string;
  readonly sourceClass: ReflexSourceClass;
  readonly sourceHandle: string | null;
  readonly startedAt: number;
  active: boolean;
  fired: boolean;
  firedCandidateId: string | null;
  endedAt: number | null;
}

/** 反射引擎单步决策。 */
export type ReflexDecision =
  | {
      readonly kind: 'fire';
      readonly channel: ReflexChannel;
      readonly candidate: ReflexCandidate;
      readonly episode: Episode;
      readonly input: Json;
    }
  | { readonly kind: 'none'; readonly reason: string }
  | { readonly kind: 'suppressed'; readonly reason: string; readonly episodeId: string | null };

/** 一次反射候选执行的完整结果。 */
export interface ReflexExecution {
  readonly candidateId: string;
  readonly actionId: string;
  readonly executed: boolean;
  readonly reason: string | null;
  readonly result: PrimitiveResult | null;
}

/** 反射 P1 优先级常量。 */
export const REFLEX_PRIORITY = 1 as const;

/** 可选资源仲裁器最小接口（P1 反射抢占低优先级占用）。 */
export interface ReflexResourceArbiter {
  acquire(
    request: {
      readonly ownerRunId: string;
      readonly ownerKind: 'reflex';
      readonly resources: readonly string[];
      readonly priority: typeof REFLEX_PRIORITY;
      readonly requestedAt: number;
    },
    now?: number,
  ): { readonly granted: true } | { readonly granted: false; readonly reason: string };
  release(ownerRunId: string, now?: number): readonly string[];
}
