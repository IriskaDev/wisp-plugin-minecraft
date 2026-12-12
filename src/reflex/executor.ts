/**
 * 反射候选执行器（P1 反射执行链）。
 *
 * 执行顺序：
 *   1. 拒绝 `world-mutation` 候选（反射只允许 `read-only` / `continuous-control`）；
 *   2. 插件动作白名单校验（`allowAction`）；
 *   3. P0 急停复检（`halt.isHalted` 高于 P1 反射）；
 *   4. 若候选显式声明了 `feasibility.inputBindings`，运行只读可行性探针；
 *   5. P1 资源仲裁（可选）+ P1 抢占 P2 行动脚本钩子（`preempt`）；
 *   6. 再次复检 P0 急停，登记在途动作到 `PerEntityHaltBarrier`，执行目标原语并在 `finally` 释放。
 */

import type {
  Json,
  PrimitiveContext,
  PrimitiveRegistry,
  ResolvedEntityPosition,
} from '../primitives/types.js';
import { runPrimitive } from '../primitives/types.js';
import type { PerEntityHaltBarrier } from '../runtime/halt-barrier.js';
import {
  REFLEX_PRIORITY,
  type ReflexCandidate,
  type ReflexExecution,
  type ReflexResourceArbiter,
  type ReflexSignal,
  type SignalBinding,
} from './types.js';

/** 执行器依赖。 */
export interface ReflexExecutorDeps {
  readonly primitives: PrimitiveRegistry;
  readonly haltOf: (entityId: string) => PerEntityHaltBarrier;
  /** 校验目标动作是否允许由反射自动执行；返回 null 允许，返回字符串拒绝。 */
  readonly allowAction: (actionId: string) => string | null;
  readonly now: () => number;
  /** 按实体 handle 解析实时位置（供 `look-source` 等候选使用）。 */
  readonly resolveEntityPosition?: (entityId: string, handle: string) => ResolvedEntityPosition | null;
  /** P1 抢占 P2 的钩子（终止/暂停正在运行的行动脚本并清理冲突控制状态）。 */
  readonly preempt?: (entityId: string, candidateId: string) => Promise<void> | void;
  /** 可选世界变更反射窄授权校验；未提供或返回非 null 字符串时一律拒绝执行 `world-mutation` 候选。 */
  readonly allowWorldMutation?: (candidate: ReflexCandidate, signal: ReflexSignal) => string | null;
  /** 可选额外终止/抑制校验（如死亡重生中、断连或看门狗恢复期）；返回非 null 字符串时拒绝或中止反射。 */
  readonly shouldAbort?: (entityId: string) => string | null;
  /** 可选资源仲裁器。 */
  readonly arbiter?: ReflexResourceArbiter;
}

/** 解析候选动作的 `inputBindings`。 */
export function resolveBindings(candidate: ReflexCandidate, signal: ReflexSignal): Json {
  return resolveBindingsFrom(candidate.inputBindings, signal);
}

/** 解析可行性探针的 `feasibility.inputBindings`。 */
export function resolveProbeBindings(candidate: ReflexCandidate, signal: ReflexSignal): Json {
  const probeBindings = candidate.feasibility.inputBindings;
  if (probeBindings === undefined) {
    return resolveBindings(candidate, signal);
  }
  return resolveBindingsFrom(probeBindings, signal);
}

function resolveBindingsFrom(
  bindings: Readonly<Record<string, SignalBinding>>,
  signal: ReflexSignal,
): Json {
  const out: Record<string, Json> = {};

  for (const [key, binding] of Object.entries(bindings)) {
    if ('literal' in binding) {
      out[key] = binding.literal;
      continue;
    }

    const value = walkPointer(signal, binding.signalPointer);
    if (value !== undefined) {
      out[key] = value as Json;
    }
  }

  return out;
}

function walkPointer(signal: ReflexSignal, pointer: string): unknown {
  // 兼容 `signal.sourceHandle` 与直接字段 `facts.threatDirection` 两种前缀写法
  const normalized = pointer.startsWith('signal.') ? pointer.slice('signal.'.length) : pointer;
  let cur: unknown = signal;

  for (const seg of normalized.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }

  return cur;
}

let reflexOwnerSeq = 0;

/**
 * 执行一条反射候选。
 * 永不抛未捕获异常——任何错误均收口为结构化 `ReflexExecution`。
 */
export async function executeReflexCandidate(
  deps: ReflexExecutorDeps,
  candidate: ReflexCandidate,
  signal: ReflexSignal,
  entityId: string,
  precomputedInput?: Json,
): Promise<ReflexExecution> {
  const actionId =
    candidate.target.kind === 'action' ? candidate.target.actionId : candidate.target.behaviorName;

  // 1. 反射默认严禁执行世界变更类候选，除非显式注入并放行窄授权钩子
  if (candidate.effect === 'world-mutation') {
    const deniedReason =
      deps.allowWorldMutation !== undefined
        ? deps.allowWorldMutation(candidate, signal)
        : '反射不允许执行世界变更类候选';
    if (deniedReason !== null) {
      return {
        candidateId: candidate.id,
        actionId,
        executed: false,
        reason: deniedReason,
        result: null,
      };
    }
  }

  // 2. 插件动作白名单
  const denied = deps.allowAction(actionId);
  if (denied !== null) {
    return {
      candidateId: candidate.id,
      actionId,
      executed: false,
      reason: denied,
      result: null,
    };
  }

  // 3. P0 急停与会话终止/死亡重生复检（高于 P1 反射）
  const halt = deps.haltOf(entityId);
  if (halt.isHalted) {
    return {
      candidateId: candidate.id,
      actionId,
      executed: false,
      reason: '急停中，反射被抑制',
      result: null,
    };
  }
  const abortBefore = deps.shouldAbort?.(entityId) ?? null;
  if (abortBefore !== null) {
    return {
      candidateId: candidate.id,
      actionId,
      executed: false,
      reason: abortBefore,
      result: null,
    };
  }

  // 4. 可行性探针（仅当显式声明了 feasibility.inputBindings 且所有声明键均已解析时执行）
  const probeBindings = candidate.feasibility.inputBindings;
  const probe =
    probeBindings === undefined ? null : deps.primitives.get(candidate.feasibility.actionId);
  if (probe !== null && probeBindings !== undefined) {
    const probeArgs = resolveProbeBindings(candidate, signal);
    const probeObj =
      probeArgs !== null && typeof probeArgs === 'object' && !Array.isArray(probeArgs)
        ? (probeArgs as Record<string, unknown>)
        : {};
    const declaredKeys = Object.keys(probeBindings);
    const allBound = declaredKeys.every((k) => Object.prototype.hasOwnProperty.call(probeObj, k));

    if (allBound) {
      const probeResult = await runPrimitive({
        primitive: probe,
        args: probeArgs,
        ctx: makeCtx(deps, entityId, candidate.feasibility.timeoutMs),
      });

      if (halt.isHalted) {
        return {
          candidateId: candidate.id,
          actionId,
          executed: false,
          reason: '急停中，反射被抑制',
          result: null,
        };
      }
      const abortMidProbe = deps.shouldAbort?.(entityId) ?? null;
      if (abortMidProbe !== null) {
        return {
          candidateId: candidate.id,
          actionId,
          executed: false,
          reason: abortMidProbe,
          result: null,
        };
      }
      if (
        probeResult.outcome === 'failure' ||
        probeResult.outcome === 'invalidated' ||
        probeResult.outcome === 'interrupted'
      ) {
        return {
          candidateId: candidate.id,
          actionId,
          executed: false,
          reason: `可行性不通过：${probeResult.reason}`,
          result: null,
        };
      }
    }
  }

  // 5. 查找目标原语并复检真实注册效果类别（纵深防御外部自定义 Candidate 误标）
  const target = deps.primitives.get(actionId);
  if (target === null) {
    return {
      candidateId: candidate.id,
      actionId,
      executed: false,
      reason: `目标动作 ${actionId} 未注册`,
      result: null,
    };
  }
  if (target.decl.effect === 'world-mutation') {
    const deniedTargetReason =
      deps.allowWorldMutation !== undefined
        ? deps.allowWorldMutation(candidate, signal)
        : '反射不允许执行世界变更类候选';
    if (deniedTargetReason !== null) {
      return {
        candidateId: candidate.id,
        actionId,
        executed: false,
        reason: deniedTargetReason,
        result: null,
      };
    }
  }

  reflexOwnerSeq += 1;
  const reflexOwnerId = `reflex:${entityId}:${candidate.id}:${deps.now()}:${reflexOwnerSeq}`;
  const scopedResources = candidate.resources.map((r) => `${entityId}:${r}`);
  let arbiterHeld = false;
  const reflexActionKey = `${reflexOwnerId}:${actionId}`;
  let trackedUnresolved = false;

  try {
    if (deps.arbiter !== undefined && scopedResources.length > 0) {
      const grant = deps.arbiter.acquire(
        {
          ownerRunId: reflexOwnerId,
          ownerKind: 'reflex',
          resources: scopedResources,
          priority: REFLEX_PRIORITY,
          requestedAt: deps.now(),
        },
        deps.now(),
      );
      if (!grant.granted) {
        deps.arbiter.release(reflexOwnerId, deps.now());
        return {
          candidateId: candidate.id,
          actionId,
          executed: false,
          reason: `反射资源仲裁未通过：${grant.reason}`,
          result: null,
        };
      }
      arbiterHeld = true;
    }

    // P1 抢占 P2：礼貌看人 (`look-source`) 绝不强杀正在执行的脚本；其余抢占型反射先让行动脚本让出控制权
    if (deps.preempt !== undefined && candidate.id !== 'look-source') {
      try {
        await deps.preempt(entityId, candidate.id);
      } catch {
        // 抢占钩子异常不阻断保命反射
      }
    }

    // 抢占期间若 P0 急停或死亡重生/断连生效，立即停手
    if (halt.isHalted) {
      return {
        candidateId: candidate.id,
        actionId,
        executed: false,
        reason: '急停中，反射被抑制',
        result: null,
      };
    }
    const abortPostPreempt = deps.shouldAbort?.(entityId) ?? null;
    if (abortPostPreempt !== null) {
      return {
        candidateId: candidate.id,
        actionId,
        executed: false,
        reason: abortPostPreempt,
        result: null,
      };
    }

    halt.addUnresolvedAction(reflexActionKey);
    trackedUnresolved = true;

    const result = await runPrimitive({
      primitive: target,
      args: precomputedInput ?? resolveBindings(candidate, signal),
      ctx: makeCtx(deps, entityId, candidate.maxDurationMs),
    });

    return {
      candidateId: candidate.id,
      actionId,
      executed: true,
      reason: result.outcome === 'success' ? null : result.reason,
      result,
    };
  } catch (err) {
    return {
      candidateId: candidate.id,
      actionId,
      executed: false,
      reason: err instanceof Error ? err.message : String(err),
      result: null,
    };
  } finally {
    if (trackedUnresolved) {
      halt.markActionStopped(reflexActionKey);
    }
    if (arbiterHeld) {
      deps.arbiter?.release(reflexOwnerId, deps.now());
    }
  }
}

function makeCtx(deps: ReflexExecutorDeps, entityId: string, budgetMs: number): PrimitiveContext {
  return {
    entityId,
    resolveEntityPosition: (handle: string) => deps.resolveEntityPosition?.(entityId, handle) ?? null,
    checkAlive: () => {
      const halt = deps.haltOf(entityId);
      if (halt.isHalted) {
        return { ok: false, reason: halt.reason ?? '急停中' };
      }
      const abortReason = deps.shouldAbort?.(entityId) ?? null;
      if (abortReason !== null) {
        return { ok: false, reason: abortReason };
      }
      return { ok: true };
    },
    remainingMs: budgetMs,
    now: deps.now(),
  };
}
