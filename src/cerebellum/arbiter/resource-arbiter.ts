/**
 * Layer 5 · 分层互斥资源仲裁器（`ResourceArbiter`）与可挂起槽位注册表（`SuspendableSlotRegistry`）。
 *
 * 职责边界：
 *   1. 对 `movement` / `hands` / `view` 三类互斥资源实行单一租约裁决，彻底消除多头无锁抢控；
 *   2. 支持非抢占叠加请求（`preemptive === false` 或 `layer === 'overlay'`），允许 `hands` 等独立资源
 *      在不打断 `movement`/`mode` 的前提下叠加运行，冲突时礼貌拒绝返回 `{ granted: false, reason }`；
 *   3. 支持按分层优先级与数值优先级的抢占及 `minDwellMs` 滞回保护（`escape` / `reflex` 层可穿破常规滞回）；
 *      抢占时调用被抢占租约的 `onSuspend?.(...)` 保留进度挂起，并在高优租约 `release()` 后按序恢复；
 *   4. `SuspendableSlotRegistry` 维护 `SuspendableSlotHandle`（`active -> suspended -> active/stopped`）
 *      的串行状态机，保证重复调用幂等及并发调度安全。
 */

import type {
  ArbiterLayer,
  ArbiterLease,
  ArbiterLeaseRequest,
  ArbiterResource,
  SuspendableSlotHandle,
} from '../types.js';

/** 仲裁器管辖的三类互斥资源清单。 */
export const ARBITER_RESOURCES: readonly ArbiterResource[] = ['movement', 'hands', 'view'];

const VALID_RESOURCE_SET: ReadonlySet<string> = new Set(ARBITER_RESOURCES);

/** 分层基准优先级（数值越大越优先）。 */
export const ARBITER_LAYER_RANK: Readonly<Record<ArbiterLayer, number>> = {
  reflex: 600,
  escape: 500,
  combat: 400,
  task: 300,
  mode: 200,
  overlay: 100,
};

/** 判断某层是否允许穿破常规 `minDwellMs` 滞回保护。 */
export function isHysteresisBypassLayer(layer: ArbiterLayer): boolean {
  return layer === 'escape' || layer === 'reflex';
}

/** 比较两项请求的仲裁优先级：先比分层，再比同层内数值 `priority`。 */
export function compareArbiterPrecedence(
  a: { readonly layer: ArbiterLayer; readonly priority: number },
  b: { readonly layer: ArbiterLayer; readonly priority: number },
): number {
  const rankDiff = ARBITER_LAYER_RANK[a.layer] - ARBITER_LAYER_RANK[b.layer];
  if (rankDiff !== 0) return rankDiff;
  return a.priority - b.priority;
}

/** 冲突占用摘要。 */
export interface ArbiterConflictInfo {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly layer: ArbiterLayer;
  readonly priority: number;
  readonly resource: ArbiterResource;
}

/** `ResourceArbiter.acquire` 判定结果。 */
export type ArbiterAcquireResult =
  | {
      readonly granted: true;
      readonly lease: ArbiterLease;
      readonly preemptedOwnerIds: readonly string[];
    }
  | {
      readonly granted: false;
      readonly reason: string;
      readonly blockedBy?: ArbiterConflictInfo;
    };

/** 挂起队列中的租约摘要。 */
export interface ArbiterSuspendedSummary {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly layer: ArbiterLayer;
  readonly priority: number;
  readonly resources: readonly ArbiterResource[];
  readonly suspendedAtMs: number;
  readonly suspendedByOwnerId: string;
  readonly suspendedByLayer: ArbiterLayer;
}

/** 仲裁器只读快照。 */
export interface ResourceArbiterSnapshot {
  readonly activeByResource: Readonly<Partial<Record<ArbiterResource, ArbiterConflictInfo>>>;
  readonly suspendedQueue: readonly ArbiterSuspendedSummary[];
}

/** `ResourceArbiter` 遥测跃迁事件类型。 */
export type ResourceArbiterEventKind =
  | 'arbiter.acquire'
  | 'arbiter.preempt'
  | 'arbiter.release';

/** `ResourceArbiter` 遥测跃迁事件（供黑匣子等观测器订阅）。 */
export interface ResourceArbiterEvent {
  readonly kind: ResourceArbiterEventKind;
  readonly tsMs: number;
  readonly leaseId: string;
  readonly ownerId: string;
  readonly layer: ArbiterLayer;
  readonly resources: readonly ArbiterResource[];
  readonly preemptedOwnerIds?: readonly string[];
}

/** `ResourceArbiter` 构造选项。 */
export interface ResourceArbiterOptions {
  readonly now?: () => number;
  readonly defaultMinDwellMs?: number;
  readonly onError?: (err: unknown, context: string) => void;
  readonly onEvent?: (event: ResourceArbiterEvent) => void;
}

type InternalLeaseState = 'acquiring' | 'active' | 'suspending' | 'suspended' | 'stopped';

interface InternalLeaseRecord {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly layer: ArbiterLayer;
  readonly priority: number;
  readonly resources: readonly ArbiterResource[];
  readonly minDwellMs: number;
  readonly acquiredAtMs: number;
  readonly reason: string;
  readonly onSuspend:
    | ((byOwnerId: string, byLayer: ArbiterLayer) => Promise<void> | void)
    | undefined;
  readonly onResume: (() => Promise<void> | void) | undefined;
  lastActivatedAtMs: number;
  state: InternalLeaseState;
  suspendedAtMs: number | null;
  suspendedSeq: number;
  suspendedByOwnerId: string | null;
  suspendedByLayer: ArbiterLayer | null;
  suspendPromise: Promise<void> | null;
  pendingSuspendPromises: Promise<void>[];
  releasePromise: Promise<void> | null;
  readonly handle: ArbiterLease;
}

function normalizeMinDwellMs(value: number | undefined, fallback: number): number {
  const candidate = value ?? fallback;
  if (!Number.isFinite(candidate) || candidate <= 0) return 0;
  return candidate;
}

function toConflictInfo(
  record: InternalLeaseRecord,
  resource: ArbiterResource,
): ArbiterConflictInfo {
  return {
    leaseId: record.leaseId,
    ownerId: record.ownerId,
    layer: record.layer,
    priority: record.priority,
    resource,
  };
}

/**
 * 分层互斥资源仲裁器。
 *
 * 每类互斥资源（`movement` / `hands` / `view`）在任意时刻至多归属一条活跃租约；
 * 支持非抢占叠加、滞回保护、高优抢占挂起与释放后按优先级恢复。
 */
export class ResourceArbiter {
  readonly #now: () => number;
  readonly #defaultMinDwellMs: number;
  readonly #onError: ((err: unknown, context: string) => void) | undefined;
  readonly #onEvent: ((event: ResourceArbiterEvent) => void) | undefined;
  readonly #activeByResource = new Map<ArbiterResource, InternalLeaseRecord>();
  readonly #leasesById = new Map<string, InternalLeaseRecord>();
  readonly #suspendedLeases = new Map<string, InternalLeaseRecord>();
  readonly #inFlightReleases = new Map<string, Promise<void>>();
  readonly #inFlightSuspendsByResource = new Map<ArbiterResource, Set<Promise<void>>>();
  #leaseSeq = 0;
  #suspendSeq = 0;

  constructor(options: ResourceArbiterOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#defaultMinDwellMs = normalizeMinDwellMs(options.defaultMinDwellMs, 0);
    this.#onError = options.onError;
    this.#onEvent = options.onEvent;
  }

  /** 申请一组互斥资源的租约。 */
  async acquire(request: ArbiterLeaseRequest): Promise<ArbiterAcquireResult> {
    if (request.ownerId.trim() === '') {
      return { granted: false, reason: 'invalid-owner-id' };
    }
    if (!Number.isFinite(request.priority)) {
      return { granted: false, reason: 'invalid-priority' };
    }

    const uniqueResources: ArbiterResource[] = [];
    const seenRes = new Set<ArbiterResource>();
    for (const rawRes of request.resources) {
      if (!VALID_RESOURCE_SET.has(rawRes)) {
        return { granted: false, reason: `invalid-resource:${String(rawRes)}` };
      }
      if (!seenRes.has(rawRes)) {
        seenRes.add(rawRes);
        uniqueResources.push(rawRes);
      }
    }
    if (uniqueResources.length === 0) {
      return { granted: false, reason: 'empty-resources' };
    }

    const nowMs = this.#now();
    const conflicts: { readonly resource: ArbiterResource; readonly record: InternalLeaseRecord }[] = [];
    for (const res of uniqueResources) {
      const holder = this.#activeByResource.get(res);
      if (holder !== undefined) {
        conflicts.push({ resource: res, record: holder });
      }
    }

    const isNonPreemptive = !request.preemptive || request.layer === 'overlay';
    if (conflicts.length > 0 && isNonPreemptive) {
      const first = conflicts[0];
      if (first !== undefined) {
        return {
          granted: false,
          reason: `resource-busy:${first.resource}:${first.record.ownerId}`,
          blockedBy: toConflictInfo(first.record, first.resource),
        };
      }
    }

    const bypassHysteresis = isHysteresisBypassLayer(request.layer);
    for (const { resource, record } of conflicts) {
      if (compareArbiterPrecedence(request, record) <= 0) {
        return {
          granted: false,
          reason: `insufficient-priority:${resource}:${record.ownerId}`,
          blockedBy: toConflictInfo(record, resource),
        };
      }
      if (!bypassHysteresis && record.state === 'active' && record.minDwellMs > 0) {
        const elapsedMs = Math.max(0, nowMs - record.lastActivatedAtMs);
        if (elapsedMs < record.minDwellMs) {
          return {
            granted: false,
            reason: `hysteresis-dwell:${resource}:${record.minDwellMs - elapsedMs}ms`,
            blockedBy: toConflictInfo(record, resource),
          };
        }
      }
    }

    const uniqueVictims: InternalLeaseRecord[] = [];
    const seenVictimIds = new Set<string>();
    for (const { record } of conflicts) {
      if (!seenVictimIds.has(record.leaseId)) {
        seenVictimIds.add(record.leaseId);
        uniqueVictims.push(record);
      }
    }

    const inheritedInFlightSuspends = this.#collectInFlightSuspends(uniqueResources);

    this.#leaseSeq += 1;
    const leaseId = `lease-${this.#leaseSeq}`;
    const frozenResources = Object.freeze([...uniqueResources]);
    const minDwellMs = normalizeMinDwellMs(request.minDwellMs, this.#defaultMinDwellMs);

    const record: InternalLeaseRecord = {
      leaseId,
      ownerId: request.ownerId,
      layer: request.layer,
      priority: request.priority,
      resources: frozenResources,
      minDwellMs,
      acquiredAtMs: nowMs,
      lastActivatedAtMs: nowMs,
      reason: request.reason,
      onSuspend: request.onSuspend,
      onResume: request.onResume,
      state:
        uniqueVictims.length === 0 && inheritedInFlightSuspends.length === 0
          ? 'active'
          : 'acquiring',
      suspendedAtMs: null,
      suspendedSeq: 0,
      suspendedByOwnerId: null,
      suspendedByLayer: null,
      suspendPromise: null,
      pendingSuspendPromises: [],
      releasePromise: null,
      handle: {
        leaseId,
        ownerId: request.ownerId,
        layer: request.layer,
        priority: request.priority,
        resources: frozenResources,
        acquiredAtMs: nowMs,
        isActive: () => record.state === 'active',
        release: () => this.release(leaseId),
      },
    };

    const activeVictimsToSuspend: InternalLeaseRecord[] = [];
    const preemptedOwnerIds: string[] = [];
    const pendingSuspendSet = new Set<Promise<void>>(inheritedInFlightSuspends);

    for (const victim of uniqueVictims) {
      for (const res of victim.resources) {
        if (this.#activeByResource.get(res)?.leaseId === victim.leaseId) {
          this.#activeByResource.delete(res);
        }
      }
      preemptedOwnerIds.push(victim.ownerId);

      if (victim.state === 'acquiring') {
        // 尚在等待旧租约挂起回调期间即被更高优先请求抢占：继承其在途挂起屏障后再取消激活
        for (const p of victim.pendingSuspendPromises) {
          pendingSuspendSet.add(p);
        }
        if (victim.suspendPromise !== null) {
          pendingSuspendSet.add(victim.suspendPromise);
        }
        victim.state = 'stopped';
        this.#leasesById.delete(victim.leaseId);
        continue;
      }

      activeVictimsToSuspend.push(victim);
      if (victim.onResume !== undefined) {
        this.#suspendSeq += 1;
        victim.state = 'suspending';
        victim.suspendedAtMs = nowMs;
        victim.suspendedSeq = this.#suspendSeq;
        victim.suspendedByOwnerId = request.ownerId;
        victim.suspendedByLayer = request.layer;
      } else {
        victim.state = 'stopped';
        this.#leasesById.delete(victim.leaseId);
      }
    }

    for (const res of record.resources) {
      this.#activeByResource.set(res, record);
    }
    this.#leasesById.set(leaseId, record);

    const victimTasks: {
      readonly victim: InternalLeaseRecord;
      readonly task: Promise<void>;
      readonly resolveTask: () => void;
    }[] = [];
    for (const victim of activeVictimsToSuspend) {
      let resolveTask!: () => void;
      const task = new Promise<void>((resolve) => {
        resolveTask = resolve;
      });
      victim.suspendPromise = task;
      this.#registerInFlightSuspend(victim.resources, task);
      pendingSuspendSet.add(task);
      victimTasks.push({ victim, task, resolveTask });
    }

    if (pendingSuspendSet.size > 0) {
      record.pendingSuspendPromises.push(...pendingSuspendSet);
    }

    for (const { victim, task, resolveTask } of victimTasks) {
      void (async () => {
        if (victim.onSuspend !== undefined) {
          try {
            await victim.onSuspend(request.ownerId, request.layer);
          } catch (err) {
            this.#reportError(err, `onSuspend:${victim.ownerId}`);
          }
        }
      })().finally(() => {
        this.#unregisterInFlightSuspend(victim.resources, task);
        if (victim.suspendPromise === task) {
          victim.suspendPromise = null;
        }
        if (victim.onResume !== undefined && victim.state === 'suspending') {
          victim.state = 'suspended';
          this.#suspendedLeases.set(victim.leaseId, victim);
        }
        resolveTask();
      });
    }

    if (record.pendingSuspendPromises.length > 0) {
      await Promise.allSettled(record.pendingSuspendPromises);
    }

    if (record.state !== 'acquiring' && record.state !== 'active') {
      // 在等待被抢占方 onSuspend 期间，本租约已被更高优抢占或外部释放
      for (const res of record.resources) {
        if (this.#activeByResource.get(res)?.leaseId === record.leaseId) {
          this.#activeByResource.delete(res);
        }
      }
      this.#leasesById.delete(leaseId);
      await this.#drainResumeQueue();
      return { granted: false, reason: 'preempted-during-acquire' };
    }

    record.state = 'active';
    if (this.#onEvent !== undefined) {
      const eventTsMs = this.#now();
      if (preemptedOwnerIds.length > 0) {
        this.#emitEvent({
          kind: 'arbiter.preempt',
          tsMs: eventTsMs,
          leaseId,
          ownerId: request.ownerId,
          layer: request.layer,
          resources: frozenResources,
          preemptedOwnerIds: [...preemptedOwnerIds],
        });
      }
      this.#emitEvent({
        kind: 'arbiter.acquire',
        tsMs: eventTsMs,
        leaseId,
        ownerId: request.ownerId,
        layer: request.layer,
        resources: frozenResources,
      });
    }
    return {
      granted: true,
      lease: record.handle,
      preemptedOwnerIds,
    };
  }

  /** 释放指定租约（幂等）；若释放的是活跃租约，会触发挂起项恢复队列。 */
  release(leaseId: string): Promise<void> {
    const existingRelease = this.#inFlightReleases.get(leaseId);
    if (existingRelease !== undefined) {
      return existingRelease;
    }
    const record = this.#leasesById.get(leaseId);
    if (record === undefined) {
      return Promise.resolve();
    }
    if (record.releasePromise !== null) {
      return record.releasePromise;
    }
    if (record.state === 'stopped') {
      this.#leasesById.delete(leaseId);
      return Promise.resolve();
    }

    const wasSuspending = record.state === 'suspending';
    const wasActiveOrAcquiring = record.state === 'active' || record.state === 'acquiring';
    record.state = 'stopped';
    this.#leasesById.delete(leaseId);
    this.#suspendedLeases.delete(leaseId);

    for (const res of record.resources) {
      if (this.#activeByResource.get(res)?.leaseId === leaseId) {
        this.#activeByResource.delete(res);
      }
    }

    if (this.#onEvent !== undefined) {
      this.#emitEvent({
        kind: 'arbiter.release',
        tsMs: this.#now(),
        leaseId,
        ownerId: record.ownerId,
        layer: record.layer,
        resources: record.resources,
      });
    }

    if (!wasActiveOrAcquiring) {
      if (wasSuspending && record.suspendPromise !== null) {
        const p = record.suspendPromise
          .catch(() => undefined)
          .finally(() => {
            if (this.#inFlightReleases.get(leaseId) === p) {
              this.#inFlightReleases.delete(leaseId);
            }
          });
        record.releasePromise = p;
        this.#inFlightReleases.set(leaseId, p);
        return p;
      }
      return Promise.resolve();
    }

    const pendingSuspends = record.pendingSuspendPromises;
    const p = (async () => {
      if (pendingSuspends.length > 0) {
        await Promise.allSettled(pendingSuspends);
      }
      await this.#drainResumeQueue();
    })().finally(() => {
      if (this.#inFlightReleases.get(leaseId) === p) {
        this.#inFlightReleases.delete(leaseId);
      }
    });
    record.releasePromise = p;
    this.#inFlightReleases.set(leaseId, p);
    return p;
  }

  /** 释放某 `ownerId` 持有的全部活跃与挂起租约，返回被释放条数。 */
  async releaseOwner(ownerId: string): Promise<number> {
    const targets: string[] = [];
    for (const rec of this.#leasesById.values()) {
      if (rec.ownerId === ownerId) {
        targets.push(rec.leaseId);
      }
    }
    for (const id of targets) {
      await this.release(id);
    }
    return targets.length;
  }

  /**
   * 强清全部活跃与挂起租约且**不触发恢复队列**（用于 P0 急停或运行时销毁）。
   */
  clear(): void {
    for (const rec of this.#leasesById.values()) {
      rec.state = 'stopped';
    }
    this.#activeByResource.clear();
    this.#suspendedLeases.clear();
    this.#leasesById.clear();
    this.#inFlightSuspendsByResource.clear();
  }

  /** 查询某资源当前活跃租约（未占用或尚在挂起交接中返回 `null`）。 */
  activeLease(resource: ArbiterResource): ArbiterLease | null {
    const rec = this.#activeByResource.get(resource);
    if (rec === undefined || rec.state !== 'active') return null;
    return rec.handle;
  }

  /** 判断某资源当前是否完全空闲（无活跃、交接中或未决挂起屏障）。 */
  isResourceFree(resource: ArbiterResource): boolean {
    return !this.#activeByResource.has(resource) && !this.#hasInFlightSuspend(resource);
  }

  /** 返回当前全部活跃租约（按 leaseId 去重）。 */
  activeLeases(): readonly ArbiterLease[] {
    const seen = new Set<string>();
    const out: ArbiterLease[] = [];
    for (const rec of this.#activeByResource.values()) {
      if (rec.state !== 'active' || seen.has(rec.leaseId)) continue;
      seen.add(rec.leaseId);
      out.push(rec.handle);
    }
    return out;
  }

  /** 返回当前排队等待恢复的挂起租约摘要（按恢复优先级降序）。 */
  suspendedLeases(): readonly ArbiterSuspendedSummary[] {
    return this.#sortedSuspendedRecords().map((rec) => ({
      leaseId: rec.leaseId,
      ownerId: rec.ownerId,
      layer: rec.layer,
      priority: rec.priority,
      resources: rec.resources,
      suspendedAtMs: rec.suspendedAtMs ?? rec.acquiredAtMs,
      suspendedByOwnerId: rec.suspendedByOwnerId ?? '',
      suspendedByLayer: rec.suspendedByLayer ?? 'reflex',
    }));
  }

  /** 返回只读状态快照（供调试与测试断言）。 */
  snapshot(): ResourceArbiterSnapshot {
    const activeByResource: Partial<Record<ArbiterResource, ArbiterConflictInfo>> = {};
    for (const res of ARBITER_RESOURCES) {
      const rec = this.#activeByResource.get(res);
      if (rec !== undefined && rec.state === 'active') {
        activeByResource[res] = toConflictInfo(rec, res);
      }
    }
    return {
      activeByResource,
      suspendedQueue: this.suspendedLeases(),
    };
  }

  #registerInFlightSuspend(resources: readonly ArbiterResource[], task: Promise<void>): void {
    for (const res of resources) {
      let set = this.#inFlightSuspendsByResource.get(res);
      if (set === undefined) {
        set = new Set<Promise<void>>();
        this.#inFlightSuspendsByResource.set(res, set);
      }
      set.add(task);
    }
  }

  #unregisterInFlightSuspend(resources: readonly ArbiterResource[], task: Promise<void>): void {
    for (const res of resources) {
      const set = this.#inFlightSuspendsByResource.get(res);
      if (set === undefined) continue;
      set.delete(task);
      if (set.size === 0) {
        this.#inFlightSuspendsByResource.delete(res);
      }
    }
  }

  #collectInFlightSuspends(resources: readonly ArbiterResource[]): Promise<void>[] {
    const collected = new Set<Promise<void>>();
    for (const res of resources) {
      const set = this.#inFlightSuspendsByResource.get(res);
      if (set === undefined) continue;
      for (const task of set) {
        collected.add(task);
      }
    }
    return [...collected];
  }

  #hasInFlightSuspend(resource: ArbiterResource): boolean {
    const set = this.#inFlightSuspendsByResource.get(resource);
    return set !== undefined && set.size > 0;
  }

  #sortedSuspendedRecords(): InternalLeaseRecord[] {
    return [...this.#suspendedLeases.values()].sort(
      (a, b) => compareArbiterPrecedence(b, a) || b.suspendedSeq - a.suspendedSeq,
    );
  }

  async #drainResumeQueue(): Promise<void> {
    while (true) {
      const candidates = this.#sortedSuspendedRecords();
      if (candidates.length === 0) return;

      const blockedResources = new Set<ArbiterResource>();
      const batchToResume: InternalLeaseRecord[] = [];
      const nowMs = this.#now();

      for (const cand of candidates) {
        const canClaimAll = cand.resources.every(
          (res) =>
            !this.#activeByResource.has(res) &&
            !this.#hasInFlightSuspend(res) &&
            !blockedResources.has(res),
        );
        if (!canClaimAll) {
          // 保留高优挂起项所需资源，防止低优项插队抢占导致高优饥饿
          for (const res of cand.resources) {
            blockedResources.add(res);
          }
          continue;
        }

        this.#suspendedLeases.delete(cand.leaseId);
        cand.state = 'active';
        cand.lastActivatedAtMs = nowMs;
        cand.suspendedAtMs = null;
        cand.suspendedByOwnerId = null;
        cand.suspendedByLayer = null;
        for (const res of cand.resources) {
          this.#activeByResource.set(res, cand);
        }
        batchToResume.push(cand);
      }

      if (batchToResume.length === 0) return;

      let hadFailureThatFreedResources = false;
      for (const cand of batchToResume) {
        if (cand.state !== 'active') continue;
        try {
          await cand.onResume?.();
          if (cand.state === 'active' && this.#onEvent !== undefined) {
            this.#emitEvent({
              kind: 'arbiter.acquire',
              tsMs: this.#now(),
              leaseId: cand.leaseId,
              ownerId: cand.ownerId,
              layer: cand.layer,
              resources: cand.resources,
            });
          }
        } catch (err) {
          this.#reportError(err, `onResume:${cand.ownerId}`);
          // 若恢复回调抛错，撤销该租约对资源的占用，避免死锁资源并继续尝试后续挂起项
          if (cand.state === 'active') {
            cand.state = 'stopped';
            this.#leasesById.delete(cand.leaseId);
            for (const res of cand.resources) {
              if (this.#activeByResource.get(res)?.leaseId === cand.leaseId) {
                this.#activeByResource.delete(res);
              }
            }
            hadFailureThatFreedResources = true;
          } else if (cand.state === 'suspended') {
            this.#suspendedLeases.delete(cand.leaseId);
            cand.state = 'stopped';
            this.#leasesById.delete(cand.leaseId);
          }
        }
      }

      if (!hadFailureThatFreedResources) {
        return;
      }
    }
  }

  #reportError(err: unknown, context: string): void {
    this.#onError?.(err, context);
  }

  #emitEvent(event: ResourceArbiterEvent): void {
    if (this.#onEvent === undefined) return;
    try {
      this.#onEvent(event);
    } catch (err) {
      this.#reportError(err, `onEvent:${event.kind}`);
    }
  }
}

// ============================================================================
// SuspendableSlotRegistry · 可挂起执行槽位注册表与状态机
// ============================================================================

/** 可挂起槽位三态。 */
export type SuspendableSlotState = 'active' | 'suspended' | 'stopped';

/** 槽位注册规格。 */
export interface SuspendableSlotSpec {
  readonly slotId: string;
  readonly kind?: string;
  readonly onSuspend: (reason: string) => Promise<void> | void;
  readonly onResume: () => Promise<void> | void;
  readonly onStop?: (reason: string) => Promise<void> | void;
}

/** 受托管的可挂起槽位句柄（扩展冻结契约 `SuspendableSlotHandle`）。 */
export interface ManagedSuspendableSlot extends SuspendableSlotHandle {
  readonly kind?: string;
  readonly suspendCount: number;
  readonly resumeCount: number;
  readonly lastSuspendReason: string | null;
  stop(reason?: string): Promise<void>;
}

class ManagedSlotImpl implements ManagedSuspendableSlot {
  readonly slotId: string;
  readonly kind?: string;
  readonly #onSuspend: (reason: string) => Promise<void> | void;
  readonly #onResume: () => Promise<void> | void;
  readonly #onStop: ((reason: string) => Promise<void> | void) | undefined;

  #state: SuspendableSlotState = 'active';
  #stopRequested = false;
  #suspendCount = 0;
  #resumeCount = 0;
  #lastSuspendReason: string | null = null;
  #opChain: Promise<void> = Promise.resolve();
  #inFlightStop: Promise<void> | null = null;

  constructor(spec: SuspendableSlotSpec) {
    this.slotId = spec.slotId;
    if (spec.kind !== undefined) {
      this.kind = spec.kind;
    }
    this.#onSuspend = spec.onSuspend;
    this.#onResume = spec.onResume;
    this.#onStop = spec.onStop;
  }

  get state(): SuspendableSlotState {
    return this.#state;
  }

  get suspendCount(): number {
    return this.#suspendCount;
  }

  get resumeCount(): number {
    return this.#resumeCount;
  }

  get lastSuspendReason(): string | null {
    return this.#lastSuspendReason;
  }

  suspend(reason: string): Promise<void> {
    if (this.#stopRequested || this.#state === 'stopped') {
      return this.#inFlightStop ?? Promise.resolve();
    }
    const run = this.#opChain.then(async () => {
      if (this.#stopRequested || this.#state !== 'active') {
        return;
      }
      await this.#onSuspend(reason);
      this.#state = 'suspended';
      this.#suspendCount += 1;
      this.#lastSuspendReason = reason;
    });
    this.#opChain = run.catch(() => {});
    return run;
  }

  resume(): Promise<void> {
    if (this.#stopRequested || this.#state === 'stopped') {
      return this.#inFlightStop ?? Promise.resolve();
    }
    const run = this.#opChain.then(async () => {
      if (this.#stopRequested || this.#state !== 'suspended') {
        return;
      }
      await this.#onResume();
      if (this.#stopRequested) {
        return;
      }
      this.#state = 'active';
      this.#resumeCount += 1;
      this.#lastSuspendReason = null;
    });
    this.#opChain = run.catch(() => {});
    return run;
  }

  stop(reason = 'stopped'): Promise<void> {
    if (this.#state === 'stopped') {
      return Promise.resolve();
    }
    this.#stopRequested = true;
    if (this.#inFlightStop !== null) {
      return this.#inFlightStop;
    }
    const run = this.#opChain.then(async () => {
      if (this.#state === 'stopped') {
        return;
      }
      try {
        await this.#onStop?.(reason);
      } finally {
        this.#state = 'stopped';
        this.#lastSuspendReason = null;
      }
    });
    this.#inFlightStop = run;
    this.#opChain = run.catch(() => {});
    return run;
  }
}

/**
 * 可挂起槽位注册表。
 *
 * 维护所有已登记槽位的生命周期（`active -> suspended -> active/stopped`），
 * 按单槽操作串行队列保证并发与重复状态转换的幂等安全。
 */
export class SuspendableSlotRegistry {
  readonly #slots = new Map<string, ManagedSlotImpl>();

  /** 注册一个新槽位（初始为 `active`）；若同 `slotId` 仍未 `stopped`，拒绝覆盖。 */
  register(spec: SuspendableSlotSpec): ManagedSuspendableSlot {
    if (spec.slotId.trim() === '') {
      throw new Error('SuspendableSlotRegistry: slotId 不能为空');
    }
    const existing = this.#slots.get(spec.slotId);
    if (existing !== undefined && existing.state !== 'stopped') {
      throw new Error(`SuspendableSlotRegistry: 槽位 "${spec.slotId}" 处于 ${existing.state} 状态，禁止重复注册`);
    }
    const slot = new ManagedSlotImpl(spec);
    this.#slots.set(spec.slotId, slot);
    return slot;
  }

  get(slotId: string): ManagedSuspendableSlot | null {
    return this.#slots.get(slotId) ?? null;
  }

  has(slotId: string): boolean {
    return this.#slots.has(slotId);
  }

  list(filter?: { readonly state?: SuspendableSlotState }): readonly ManagedSuspendableSlot[] {
    const out: ManagedSuspendableSlot[] = [];
    for (const slot of this.#slots.values()) {
      if (filter?.state !== undefined && slot.state !== filter.state) continue;
      out.push(slot);
    }
    return out;
  }

  async suspend(slotId: string, reason: string): Promise<boolean> {
    const slot = this.#slots.get(slotId);
    if (slot === undefined || slot.state === 'stopped') return false;
    await slot.suspend(reason);
    return slot.state === 'suspended';
  }

  async resume(slotId: string): Promise<boolean> {
    const slot = this.#slots.get(slotId);
    if (slot === undefined || slot.state === 'stopped') return false;
    await slot.resume();
    return slot.state === 'active';
  }

  async stop(slotId: string, reason = 'stopped'): Promise<boolean> {
    const slot = this.#slots.get(slotId);
    if (slot === undefined) return false;
    await slot.stop(reason);
    return true;
  }

  /** 停止并从注册表移除指定槽位。 */
  async unregister(slotId: string, reason = 'unregistered'): Promise<boolean> {
    const slot = this.#slots.get(slotId);
    if (slot === undefined) return false;
    await slot.stop(reason);
    if (this.#slots.get(slotId) === slot) {
      this.#slots.delete(slotId);
    }
    return true;
  }

  async suspendAll(reason: string): Promise<number> {
    const targets = this.list({ state: 'active' });
    await Promise.all(targets.map((slot) => slot.suspend(reason)));
    return targets.length;
  }

  async resumeAll(): Promise<number> {
    const targets = this.list({ state: 'suspended' });
    await Promise.all(targets.map((slot) => slot.resume()));
    return targets.length;
  }

  async stopAll(reason = 'stopped'): Promise<number> {
    const targets = [...this.#slots.values()].filter((s) => s.state !== 'stopped');
    await Promise.allSettled(targets.map((slot) => slot.stop(reason)));
    return targets.length;
  }
}

/** 将 `SuspendableSlotHandle` 绑定为 `ArbiterLeaseRequest` 的挂起/恢复回调对。 */
export function slotLeaseCallbacks(
  slot: SuspendableSlotHandle,
  formatReason: (byOwnerId: string, byLayer: ArbiterLayer) => string = (byOwnerId, byLayer) =>
    `preempted:${byLayer}:${byOwnerId}`,
): Pick<ArbiterLeaseRequest, 'onSuspend' | 'onResume'> {
  return {
    onSuspend: (byOwnerId, byLayer) => slot.suspend(formatReason(byOwnerId, byLayer)),
    onResume: () => slot.resume(),
  };
}
