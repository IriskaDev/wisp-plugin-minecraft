/**
 * MC 反射通道声明、默认安全政策、按实体政策存储与信号生成。
 *
 * 硬安全底线：
 *   1. `unknown` 永不推断为 `hostileMob`；
 *   2. 含 `player` / `knownAlly` / `unknown` 的通道强制 `allowAttack: false`，
 *      任何尝试开启攻击的政策更新都会被 `validateMcPolicy` 拒绝；
 *   3. 受伤信号（`trigger: 'damaged'`）按真实来源分流到独立通道并标注 `oneShot: true`，
 *      确保多次独立受击在冷却后都能再次响应；
 *   4. 按 `entityId` 隔离存储政策，支持整体更新与单通道更新（供 `mc_set_reflex_policy` 使用）。
 */

import type { JsonSchema } from '../primitives/types.js';
import type {
  ReflexCandidate,
  ReflexChannel,
  ReflexChannelPolicy,
  ReflexPolicy,
  ReflexPolicyUpdateResult,
  ReflexSignal,
  ReflexSourceClass,
} from './types.js';

const OBJECT_SCHEMA: JsonSchema = { type: 'object' };

/**
 * MC 默认反射候选池（8 条：7 条非世界变更 `continuous-control` + 1 条窄门控 `clear-suffocating-block`）。
 */
export function mcReflexCandidates(): readonly ReflexCandidate[] {
  return [
    {
      id: 'escape-lava-fire',
      target: { kind: 'action', actionId: 'escape-lava-fire' },
      inputSchema: OBJECT_SCHEMA,
      inputBindings: {
        kind: { signalPointer: 'facts.kind' },
        blockName: { signalPointer: 'facts.blockName' },
      },
      effect: 'continuous-control',
      resources: ['movement'],
      maxDurationMs: 2500,
      feasibility: { actionId: 'can-move-to', timeoutMs: 200 },
    },
    {
      id: 'surface-water',
      target: { kind: 'action', actionId: 'surface-water' },
      inputSchema: OBJECT_SCHEMA,
      inputBindings: {
        oxygenLevel: { signalPointer: 'facts.oxygenLevel' },
        ceilingBlocked: { signalPointer: 'facts.ceilingBlocked' },
      },
      effect: 'continuous-control',
      resources: ['movement'],
      maxDurationMs: 8000,
      feasibility: { actionId: 'can-move-to', timeoutMs: 200 },
    },
    {
      id: 'step-out-suffocation',
      target: { kind: 'action', actionId: 'step-out-suffocation' },
      inputSchema: OBJECT_SCHEMA,
      inputBindings: {
        blockName: { signalPointer: 'facts.blockName' },
        damageFallback: { signalPointer: 'facts.damageFallback' },
        headPos: { signalPointer: 'facts.headPos' },
      },
      effect: 'continuous-control',
      resources: ['movement'],
      maxDurationMs: 1500,
      feasibility: { actionId: 'can-move-to', timeoutMs: 200 },
    },
    {
      id: 'clear-suffocating-block',
      target: { kind: 'action', actionId: 'clear-suffocating-block' },
      inputSchema: OBJECT_SCHEMA,
      inputBindings: {
        blockName: { signalPointer: 'facts.blockName' },
        damageFallback: { signalPointer: 'facts.damageFallback' },
        headPos: { signalPointer: 'facts.headPos' },
      },
      effect: 'world-mutation',
      resources: ['hands', 'view'],
      maxDurationMs: 2500,
      feasibility: { actionId: 'can-move-to', timeoutMs: 200 },
    },
    {
      id: 'flee-creeper',
      target: { kind: 'action', actionId: 'flee-creeper' },
      inputSchema: OBJECT_SCHEMA,
      inputBindings: {
        handle: { signalPointer: 'signal.sourceHandle' },
        creeperPos: { signalPointer: 'facts.creeperPos' },
        ignited: { signalPointer: 'facts.ignited' },
      },
      effect: 'continuous-control',
      resources: ['movement'],
      maxDurationMs: 3000,
      feasibility: { actionId: 'can-move-to', timeoutMs: 200 },
    },
    {
      id: 'retreat-step',
      target: { kind: 'action', actionId: 'step-back' },
      inputSchema: OBJECT_SCHEMA,
      inputBindings: {
        distance: { literal: 2 },
        tacticalDistance: { literal: 5.5 },
        direction: { signalPointer: 'facts.threatDirection' },
        handle: { signalPointer: 'signal.sourceHandle' },
      },
      effect: 'continuous-control',
      resources: ['movement'],
      maxDurationMs: 2200,
      feasibility: {
        actionId: 'can-move-to',
        timeoutMs: 200,
        inputBindings: {
          x: { signalPointer: 'facts.retreatTarget.x' },
          y: { signalPointer: 'facts.retreatTarget.y' },
          z: { signalPointer: 'facts.retreatTarget.z' },
        },
      },
    },
    {
      id: 'guard-hold',
      target: { kind: 'action', actionId: 'hold-guard' },
      inputSchema: OBJECT_SCHEMA,
      inputBindings: {},
      effect: 'continuous-control',
      resources: ['movement', 'hands'],
      maxDurationMs: 3000,
      feasibility: { actionId: 'can-move-to', timeoutMs: 200 },
    },
    {
      id: 'look-source',
      target: { kind: 'action', actionId: 'look-at' },
      inputSchema: OBJECT_SCHEMA,
      inputBindings: {
        handle: { signalPointer: 'signal.sourceHandle' },
      },
      effect: 'continuous-control',
      resources: ['view'],
      maxDurationMs: 500,
      feasibility: { actionId: 'find-visible-entity', timeoutMs: 100 },
    },
  ];
}

/**
 * MC 反射通道清单（5 条遭遇通道 + 4 条环境/苦力怕致命危险规避通道，默认全部非攻击）。
 */
export function mcReflexChannels(): readonly ReflexChannel[] {
  return [
    {
      id: 'on-lava-fire',
      type: 'avoidance',
      sourceClasses: ['unknown'],
      priority: 115,
      triggers: [{ event: 'hazard-lava-fire' }],
      candidates: ['escape-lava-fire', 'guard-hold'],
      attackCandidates: [],
      l1Candidate: 'escape-lava-fire',
      fallback: 'guard-hold',
      maxDurationMs: 2500,
      cooldownMs: 600,
      exitHoldMs: 800,
    },
    {
      id: 'on-suffocating',
      type: 'avoidance',
      sourceClasses: ['unknown'],
      priority: 112,
      triggers: [{ event: 'hazard-suffocating' }],
      candidates: ['step-out-suffocation', 'clear-suffocating-block', 'guard-hold'],
      attackCandidates: [],
      l1Candidate: 'step-out-suffocation',
      fallback: 'guard-hold',
      maxDurationMs: 2500,
      cooldownMs: 600,
      exitHoldMs: 800,
    },
    {
      id: 'on-drowning',
      type: 'avoidance',
      sourceClasses: ['unknown'],
      priority: 110,
      triggers: [{ event: 'hazard-drowning' }],
      candidates: ['surface-water'],
      attackCandidates: [],
      l1Candidate: 'surface-water',
      fallback: 'surface-water',
      maxDurationMs: 8000,
      cooldownMs: 2000,
      exitHoldMs: 800,
    },
    {
      id: 'on-creeper-fuse',
      type: 'avoidance',
      sourceClasses: ['hostileMob'],
      priority: 105,
      triggers: [{ event: 'hazard-creeper-fuse' }],
      candidates: ['flee-creeper', 'retreat-step'],
      attackCandidates: [],
      l1Candidate: 'flee-creeper',
      fallback: 'retreat-step',
      maxDurationMs: 4500,
      cooldownMs: 800,
      exitHoldMs: 1200,
    },
    {
      id: 'on-threat-nearby',
      type: 'encounter',
      sourceClasses: ['hostileMob'],
      priority: 90,
      triggers: [{ event: 'entity-nearby' }],
      candidates: ['retreat-step', 'guard-hold'],
      attackCandidates: [],
      l1Candidate: 'retreat-step',
      fallback: 'guard-hold',
      maxDurationMs: 3000,
      cooldownMs: 1200,
      exitHoldMs: 2000,
    },
    {
      id: 'on-damaged',
      type: 'encounter',
      sourceClasses: ['hostileMob'],
      priority: 100,
      triggers: [{ event: 'damaged' }],
      candidates: ['retreat-step', 'guard-hold'],
      attackCandidates: [],
      l1Candidate: 'retreat-step',
      fallback: 'guard-hold',
      maxDurationMs: 3000,
      cooldownMs: 800,
      exitHoldMs: 1500,
    },
    {
      id: 'on-player-damage',
      type: 'encounter',
      sourceClasses: ['player'],
      priority: 95,
      triggers: [{ event: 'damaged' }],
      candidates: ['retreat-step', 'guard-hold'],
      attackCandidates: [],
      l1Candidate: 'retreat-step',
      fallback: 'guard-hold',
      maxDurationMs: 2500,
      cooldownMs: 1500,
      exitHoldMs: 1500,
    },
    {
      id: 'on-unknown-damage',
      type: 'encounter',
      sourceClasses: ['unknown'],
      priority: 90,
      triggers: [{ event: 'damaged' }],
      candidates: ['retreat-step', 'guard-hold'],
      attackCandidates: [],
      l1Candidate: 'retreat-step',
      fallback: 'guard-hold',
      maxDurationMs: 2000,
      cooldownMs: 1500,
      exitHoldMs: 1500,
    },
    {
      id: 'on-player-approach',
      type: 'encounter',
      sourceClasses: ['player'],
      priority: 60,
      triggers: [{ event: 'entity-nearby' }],
      candidates: ['look-source'],
      attackCandidates: [],
      l1Candidate: 'look-source',
      fallback: 'look-source',
      maxDurationMs: 500,
      cooldownMs: 2000,
      exitHoldMs: 1000,
    },
  ];
}

/**
 * MC 默认反射政策：覆盖全部 9 条通道，全部非攻击。
 */
export function mcDefaultReflexPolicy(): ReflexPolicy {
  return {
    channels: {
      'on-lava-fire': { enabled: true, prefer: ['escape-lava-fire'], allowAttack: false },
      'on-suffocating': {
        enabled: true,
        prefer: ['step-out-suffocation', 'clear-suffocating-block'],
        allowAttack: false,
      },
      'on-drowning': { enabled: true, prefer: ['surface-water'], allowAttack: false },
      'on-creeper-fuse': { enabled: true, prefer: ['flee-creeper'], allowAttack: false },
      'on-threat-nearby': { enabled: true, prefer: ['retreat-step'], allowAttack: false },
      'on-damaged': { enabled: true, prefer: ['retreat-step'], allowAttack: false },
      'on-player-approach': { enabled: true, prefer: ['look-source'], allowAttack: false },
      'on-player-damage': { enabled: true, prefer: ['retreat-step'], allowAttack: false },
      'on-unknown-damage': { enabled: true, prefer: ['retreat-step'], allowAttack: false },
    },
    afterReflex: {
      hold: 'guard',
      deadlineMs: 5000,
      defaultAction: 'replan',
    },
  };
}

/** 实体政策查询结果。 */
export interface ReflexPolicyQuery {
  readonly policy: ReflexPolicy;
  readonly policyRevision: string | null;
  readonly digest: string | null;
  readonly source: 'custom' | 'default';
}

interface EntityReflexState {
  policy: ReflexPolicy;
  policyRevision: string;
}

/** 威胁采样条目（用于生成反射信号或解除信号）。 */
export interface ThreatSignalInput {
  readonly handle: string;
  readonly category: string | null;
  readonly distance: number | null;
  readonly direction: string | { readonly x: number; readonly z: number } | number | null;
  readonly retreatTarget?: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly trigger?: 'entity-nearby' | 'damaged';
  readonly damageType?: string | null;
  readonly sourceName?: string | null;
  readonly directSourceName?: string | null;
  readonly sourcePosition?: { readonly x: number; readonly y: number; readonly z: number } | null;
}

/**
 * MC 反射通道与按实体政策管理器。
 */
export class McReflexChannels {
  readonly #channels: readonly ReflexChannel[];
  readonly #candidates: readonly ReflexCandidate[];
  readonly #candidateById: ReadonlyMap<string, ReflexCandidate>;
  readonly #entities = new Map<string, EntityReflexState>();
  #revSeq = 0;

  constructor(
    options: {
      readonly channels?: readonly ReflexChannel[];
      readonly candidates?: readonly ReflexCandidate[];
    } = {},
  ) {
    this.#channels = options.channels ?? mcReflexChannels();
    this.#candidates = options.candidates ?? mcReflexCandidates();
    this.#candidateById = new Map(this.#candidates.map((c) => [c.id, c]));
  }

  channels(): readonly ReflexChannel[] {
    return this.#channels;
  }

  candidates(): readonly ReflexCandidate[] {
    return this.#candidates;
  }

  candidate(id: string): ReflexCandidate | null {
    return this.#candidateById.get(id) ?? null;
  }

  /** 取候选池映射（便于直接构造 `ReflexEngine`）。 */
  candidateMap(): Readonly<Record<string, ReflexCandidate>> {
    const out: Record<string, ReflexCandidate> = {};
    for (const c of this.#candidates) {
      out[c.id] = c;
    }
    return out;
  }

  /** 读取某实体的当前生效政策（未定制时回落默认安全政策）。 */
  policyOf(entityId: string): ReflexPolicyQuery {
    const state = this.#entities.get(entityId);
    if (state === undefined) {
      return {
        policy: mcDefaultReflexPolicy(),
        policyRevision: null,
        digest: null,
        source: 'default',
      };
    }
    return {
      policy: state.policy,
      policyRevision: state.policyRevision,
      digest: digestOf(state.policy),
      source: 'custom',
    };
  }

  /**
   * 设置某实体的完整反射政策（带安全校验与可选 CAS 修订校验）。
   */
  setPolicy(
    entityId: string,
    policy: ReflexPolicy,
    options: {
      readonly expectedPreviousRevision?: string | null;
      readonly policyRevision?: string;
    } = {},
  ): ReflexPolicyUpdateResult {
    const current = this.#entities.get(entityId);
    const currentRevision = current?.policyRevision ?? null;

    if (
      options.expectedPreviousRevision !== undefined &&
      currentRevision !== options.expectedPreviousRevision
    ) {
      return {
        ok: false,
        reason: 'cas-conflict',
        currentRevision,
        detail: `期望修订 ${String(options.expectedPreviousRevision)}，当前 ${String(currentRevision)}`,
        unsupported: [],
      };
    }

    const known = new Set(this.#channels.map((c) => c.id));
    const unsupported: string[] = [];
    for (const channelId of Object.keys(policy.channels)) {
      if (!known.has(channelId)) unsupported.push(channelId);
    }
    if (unsupported.length > 0) {
      return {
        ok: false,
        reason: 'unsupported',
        currentRevision,
        detail: `包含未知反射通道：${unsupported.join(', ')}`,
        unsupported,
      };
    }

    const invalid = validateMcPolicy(policy, this.#channels);
    if (invalid !== null) {
      return {
        ok: false,
        reason: 'invalid-policy',
        currentRevision,
        detail: `反射政策违反安全约束：${invalid}`,
        unsupported: [invalid],
      };
    }

    this.#revSeq += 1;
    const nextRevision = options.policyRevision ?? `pol-${this.#revSeq}`;
    this.#entities.set(entityId, {
      policy,
      policyRevision: nextRevision,
    });

    return { ok: true, policyRevision: nextRevision };
  }

  /**
   * 增量更新某实体单条通道的政策（供 `mc_set_reflex_policy` 工具直接调用）。
   */
  setChannelPolicy(
    entityId: string,
    channelId: string,
    channelPolicy: ReflexChannelPolicy,
  ): ReflexPolicyUpdateResult {
    const base = this.policyOf(entityId).policy;
    const merged: ReflexPolicy = {
      channels: {
        ...base.channels,
        [channelId]: channelPolicy,
      },
      afterReflex: base.afterReflex,
    };
    return this.setPolicy(entityId, merged);
  }

  /** 移除某实体的定制政策（回落默认安全政策）。 */
  clearPolicy(entityId: string): void {
    this.#entities.delete(entityId);
  }

  /**
   * 从本轮威胁列表生成反射信号。
   *
   * 纪律：
   *   - `category` 为未知/null/passive/object 一律归类为 `unknown`；
   *   - `entity-nearby` 对 `unknown` 与 `knownAlly` 不生成信号；
   *   - `damaged` 按来源分流到 `on-damaged` / `on-player-damage` / `on-unknown-damage`，
   *     对 `knownAlly` 不生成信号，且标记 `oneShot: true`。
   */
  signalsFrom(params: {
    readonly threats: readonly ThreatSignalInput[];
    readonly now: number;
    readonly eventIdPrefix: string;
  }): readonly ReflexSignal[] {
    const out: ReflexSignal[] = [];

    for (const t of params.threats) {
      const sourceClass = toSourceClass(t.category);
      const channelId =
        t.trigger === 'damaged'
          ? damagedChannelForClass(sourceClass)
          : channelForClass(sourceClass);

      if (channelId === null) continue;

      const isOneShot = t.trigger === 'damaged';
      out.push({
        eventId: `${params.eventIdPrefix}:${t.handle}`,
        observedAt: new Date(params.now).toISOString(),
        sourceClass,
        sourceHandle: t.handle,
        channelId,
        triggerEvent: t.trigger ?? 'entity-nearby',
        threatActive: true,
        oneShot: isOneShot,
        facts: {
          distance: t.distance,
          threatDirection: t.direction,
          ...(t.retreatTarget !== undefined && t.retreatTarget !== null
            ? { retreatTarget: t.retreatTarget }
            : {}),
          ...(typeof t.damageType === 'string' && t.damageType !== ''
            ? { damageType: t.damageType }
            : {}),
          ...(typeof t.sourceName === 'string' && t.sourceName !== ''
            ? { sourceName: t.sourceName }
            : {}),
          ...(typeof t.directSourceName === 'string' && t.directSourceName !== ''
            ? { directSourceName: t.directSourceName }
            : {}),
          ...(t.sourcePosition !== undefined && t.sourcePosition !== null
            ? { sourcePosition: t.sourcePosition }
            : {}),
        },
      });
    }

    return out;
  }

  /** 为本轮消失的持续威胁生成 `threatActive: false` 解除信号，复位 episode。 */
  clearsFor(params: {
    readonly activeHandles: readonly {
      readonly handle: string;
      readonly category: string | null;
      readonly trigger?: 'entity-nearby' | 'damaged';
    }[];
    readonly now: number;
    readonly eventIdPrefix: string;
  }): readonly ReflexSignal[] {
    const out: ReflexSignal[] = [];

    for (const t of params.activeHandles) {
      const sourceClass = toSourceClass(t.category);
      const channelId =
        t.trigger === 'damaged'
          ? damagedChannelForClass(sourceClass)
          : channelForClass(sourceClass);
      if (channelId === null) continue;

      out.push(
        this.clearSignal({
          channelId,
          sourceClass,
          handle: t.handle,
          now: params.now,
          eventIdPrefix: params.eventIdPrefix,
        }),
      );
    }

    return out;
  }

  /** 生成单条威胁解除信号。 */
  clearSignal(params: {
    readonly channelId: string;
    readonly sourceClass: ReflexSourceClass;
    readonly handle: string | null;
    readonly now: number;
    readonly eventIdPrefix: string;
  }): ReflexSignal {
    return {
      eventId: `${params.eventIdPrefix}:clear:${params.handle ?? 'any'}`,
      observedAt: new Date(params.now).toISOString(),
      sourceClass: params.sourceClass,
      sourceHandle: params.handle,
      channelId: params.channelId,
      threatActive: false,
      facts: {},
    };
  }
}

/**
 * 保守地将 MC 实体类别映射为反射来源类别。
 * 仅承认确定的三类：`player` / `knownAlly` / `hostileMob`；其余一律 `unknown`。
 */
export function toSourceClass(category: string | null): ReflexSourceClass {
  switch (category) {
    case 'player':
      return 'player';
    case 'knownAlly':
      return 'knownAlly';
    case 'hostileMob':
      return 'hostileMob';
    default:
      return 'unknown';
  }
}

/** `entity-nearby` 触发时的来源 -> 通道映射。`knownAlly` 与 `unknown` 无通道。 */
export function channelForClass(sourceClass: ReflexSourceClass): string | null {
  switch (sourceClass) {
    case 'hostileMob':
      return 'on-threat-nearby';
    case 'player':
      return 'on-player-approach';
    case 'knownAlly':
      return null;
    case 'unknown':
      return null;
  }
}

/** `damaged` 触发时的来源 -> 通道映射。`knownAlly` 返回 null，不盲目吞入 unknown。 */
export function damagedChannelForClass(sourceClass: ReflexSourceClass): string | null {
  switch (sourceClass) {
    case 'hostileMob':
      return 'on-damaged';
    case 'player':
      return 'on-player-damage';
    case 'unknown':
      return 'on-unknown-damage';
    case 'knownAlly':
      return null;
  }
}

/**
 * 校验一份 MC 反射政策。
 *
 * 通过返回 `null`，违规则返回首个错误码：
 *   - `unknown-channel`
 *   - `prefer-not-in-channel`
 *   - `prefer-attack-without-allow`
 *   - `attack-on-risky-source`（`player` / `knownAlly` / `unknown` 通道严禁 `allowAttack: true`）
 *   - `bad-after-reflex-deadline` / `after-reflex-deadline-too-long`
 */
export function validateMcPolicy(
  policy: ReflexPolicy,
  channels: readonly ReflexChannel[],
): string | null {
  const byId = new Map(channels.map((c) => [c.id, c]));

  for (const [channelId, cp] of Object.entries(policy.channels)) {
    const channel = byId.get(channelId);
    if (channel === undefined) return 'unknown-channel';

    for (const c of cp.prefer) {
      if (!channel.candidates.includes(c)) return 'prefer-not-in-channel';
    }

    if (!cp.allowAttack) {
      for (const c of cp.prefer) {
        if (channel.attackCandidates.includes(c)) return 'prefer-attack-without-allow';
      }
    }

    const risky = channel.sourceClasses.some(
      (sc) => sc === 'player' || sc === 'knownAlly' || sc === 'unknown',
    );
    if (risky && cp.allowAttack) return 'attack-on-risky-source';
    if (channel.type === 'avoidance' && cp.allowAttack) return 'attack-on-avoidance-channel';
  }

  const ar = policy.afterReflex;
  if (!Number.isSafeInteger(ar.deadlineMs) || ar.deadlineMs <= 0) return 'bad-after-reflex-deadline';
  if (ar.deadlineMs > 10_000) return 'after-reflex-deadline-too-long';

  return null;
}

/** 读取单条通道的政策。 */
export function channelPolicyOf(
  policy: ReflexPolicy,
  channelId: string,
): ReflexChannelPolicy | null {
  return policy.channels[channelId] ?? null;
}

function digestOf(policy: ReflexPolicy): string {
  const text = JSON.stringify(policy, Object.keys(policy).sort());
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
