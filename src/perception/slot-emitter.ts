/**
 * 动态状态槽去重、节流与保活刷新器。
 *
 * 职责：
 *   1. 按 `(scopeKey, slotKey)` 维护已发布快照，避免高频轮询重复推送未变化文本；
 *   2. 对同模式高频抖动施加 `minIntervalMs` 节流，同时允许 `clear` 立即清空过期槽位；
 *   3. 距 `ttlMs` 达到 75% 时放行保活刷新，避免静态槽位被上层误判过期；
 *   4. 输出本地 `McStateSlotUpdate` 结构，供上下文渲染器或触发器消费。
 */

import type { Json } from '../primitives/types.js';

/** 状态槽键格式约束。 */
export const SLOT_KEY_RE = /^[a-z0-9._-]{1,48}$/;
/** 状态槽标题最大字符数（按 Unicode code point 计）。 */
export const MAX_SLOT_TITLE_CHARS = 24;
/** 状态槽默认过期时间（毫秒）。 */
export const DEFAULT_SLOT_TTL_MS = 120_000;
/** 状态槽默认最小刷新间隔（毫秒）。 */
export const DEFAULT_SLOT_MIN_INTERVAL_MS = 1_500;

/** 状态槽更新模式。 */
export type McStateSlotMode = 'replace' | 'clear';

/** 本地状态槽更新载荷（同进程结构，供动态上下文渲染器消费）。 */
export interface McStateSlotUpdate {
  readonly key: string;
  readonly title: string;
  readonly mode: McStateSlotMode;
  readonly text: string;
  readonly ttlMs: number;
  readonly digest: string;
  /** 单调发送序号，区分保活刷新与内容重复。 */
  readonly emitSeq: number;
  readonly occurredAt: string;
  readonly data?: Json;
}

export interface SlotProposalInput {
  readonly key: string;
  readonly title: string;
  readonly text: string;
  readonly mode?: McStateSlotMode;
  readonly ttlMs?: number;
  readonly minIntervalMs?: number;
  readonly nowMs: number;
  /** 设为 `true` 时跳过 `minIntervalMs` 节流保护立即发布。 */
  readonly force?: boolean;
}

export type SlotEmissionDecision =
  | { readonly emit: false; readonly reason: 'invalid-key' | 'unchanged' | 'throttled' }
  | {
      readonly emit: true;
      readonly slot: {
        readonly key: string;
        readonly title: string;
        readonly mode: McStateSlotMode;
        readonly ttlMs: number;
      };
      readonly text: string;
      readonly digest: string;
      readonly emitSeq: number;
    };

interface EmittedSlotRecord {
  readonly mode: McStateSlotMode;
  readonly title: string;
  readonly text: string;
  readonly emittedAtMs: number;
  readonly ttlMs: number;
}

interface PendingSlotProposal {
  readonly key: string;
  readonly title: string;
  readonly text: string;
  readonly mode: McStateSlotMode;
  readonly ttlMs: number;
  readonly minIntervalMs: number;
  readonly proposedAtMs: number;
}

function clipCodePoints(text: string, maxChars: number): string {
  const chars = [...text];
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('');
}

function stableHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** 校验槽位键是否合法。 */
export function isValidSlotKey(key: string): boolean {
  return typeof key === 'string' && SLOT_KEY_RE.test(key);
}

/**
 * 按身体/实体维度隔离的状态槽去重与节流器。
 */
export class SlotEmitter {
  readonly #byScope = new Map<string, Map<string, EmittedSlotRecord>>();
  readonly #pendingByScope = new Map<string, Map<string, PendingSlotProposal>>();
  #emitSeq = 0;

  /** 提交一条状态槽更新提案，按去重 / 节流 / 75% TTL 保活规则裁定是否产出。 */
  propose(scopeKey: string, input: SlotProposalInput): SlotEmissionDecision {
    if (!isValidSlotKey(input.key)) {
      return { emit: false, reason: 'invalid-key' };
    }

    const mode: McStateSlotMode = input.mode ?? 'replace';
    const text = mode === 'clear' ? '' : input.text.trim();
    const ttlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.floor(input.ttlMs)
        : DEFAULT_SLOT_TTL_MS;
    const minIntervalMs =
      input.minIntervalMs !== undefined && Number.isFinite(input.minIntervalMs) && input.minIntervalMs >= 0
        ? Math.floor(input.minIntervalMs)
        : DEFAULT_SLOT_MIN_INTERVAL_MS;
    const title = clipCodePoints(input.title.trim() || input.key, MAX_SLOT_TITLE_CHARS);

    let scope = this.#byScope.get(scopeKey);
    const prev = scope?.get(input.key);

    if (prev !== undefined) {
      const elapsed = input.nowMs - prev.emittedAtMs;
      if (prev.mode === mode && prev.text === text && prev.title === title) {
        if (mode === 'clear' || (elapsed >= 0 && elapsed < Math.floor(prev.ttlMs * 0.75))) {
          this.#pendingByScope.get(scopeKey)?.delete(input.key);
          return { emit: false, reason: 'unchanged' };
        }
      } else if (
        input.force !== true &&
        mode === prev.mode &&
        elapsed >= 0 &&
        elapsed < minIntervalMs
      ) {
        let pendingScope = this.#pendingByScope.get(scopeKey);
        if (pendingScope === undefined) {
          pendingScope = new Map<string, PendingSlotProposal>();
          this.#pendingByScope.set(scopeKey, pendingScope);
        }
        pendingScope.set(input.key, {
          key: input.key,
          title,
          text,
          mode,
          ttlMs,
          minIntervalMs,
          proposedAtMs: input.nowMs,
        });
        return { emit: false, reason: 'throttled' };
      }
    } else if (mode === 'clear') {
      this.#pendingByScope.get(scopeKey)?.delete(input.key);
      return { emit: false, reason: 'unchanged' };
    }

    if (scope === undefined) {
      scope = new Map<string, EmittedSlotRecord>();
      this.#byScope.set(scopeKey, scope);
    }

    scope.set(input.key, {
      mode,
      title,
      text,
      emittedAtMs: input.nowMs,
      ttlMs,
    });
    this.#pendingByScope.get(scopeKey)?.delete(input.key);

    const digest = stableHash(`${input.key}|${mode}|${title}|${text}`);
    this.#emitSeq += 1;

    return {
      emit: true,
      slot: {
        key: input.key,
        title,
        mode,
        ttlMs,
      },
      text,
      digest,
      emitSeq: this.#emitSeq,
    };
  }

  /** 将已过节流冷却窗口的挂起尾沿更新一次性冲刷产出。 */
  flushPending(scopeKey: string, nowMs: number): readonly Extract<SlotEmissionDecision, { emit: true }>[] {
    const pendingScope = this.#pendingByScope.get(scopeKey);
    if (pendingScope === undefined || pendingScope.size === 0) return [];
    const emitted: Extract<SlotEmissionDecision, { emit: true }>[] = [];
    for (const [slotKey, pending] of [...pendingScope.entries()]) {
      const prev = this.#byScope.get(scopeKey)?.get(slotKey);
      if (
        prev !== undefined &&
        pending.mode === prev.mode &&
        nowMs - prev.emittedAtMs >= 0 &&
        nowMs - prev.emittedAtMs < pending.minIntervalMs
      ) {
        continue;
      }
      pendingScope.delete(slotKey);
      const decision = this.propose(scopeKey, {
        key: pending.key,
        title: pending.title,
        text: pending.text,
        mode: pending.mode,
        ttlMs: pending.ttlMs,
        minIntervalMs: pending.minIntervalMs,
        nowMs,
      });
      if (decision.emit) emitted.push(decision);
    }
    return emitted;
  }

  /** 读取当前最鲜活且未过 TTL 的槽位文本（优先含尾沿挂起更新；已清空或过期返回 `null`）。 */
  lastText(scopeKey: string, slotKey: string, nowMs?: number): string | null {
    const pending = this.#pendingByScope.get(scopeKey)?.get(slotKey);
    if (pending !== undefined) {
      const expiredPending =
        typeof nowMs === 'number' &&
        Number.isFinite(nowMs) &&
        nowMs - pending.proposedAtMs > pending.ttlMs;
      if (!expiredPending) {
        return pending.mode === 'clear' ? null : pending.text;
      }
    }
    const rec = this.#byScope.get(scopeKey)?.get(slotKey);
    if (rec === undefined || rec.mode === 'clear') return null;
    if (typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs - rec.emittedAtMs > rec.ttlMs) {
      return null;
    }
    return rec.text;
  }

  /** 清理单个实体/身体维度的全部槽位状态。 */
  clearScope(scopeKey: string): void {
    this.#byScope.delete(scopeKey);
    this.#pendingByScope.delete(scopeKey);
  }

  /** 清空全部槽位状态。 */
  clearAll(): void {
    this.#byScope.clear();
    this.#pendingByScope.clear();
  }
}

/** 将 `SlotEmitter.propose` 的放行决策封装为本地 `McStateSlotUpdate`。 */
export function buildStateSlotUpdate(input: {
  readonly decision: Extract<SlotEmissionDecision, { emit: true }>;
  readonly occurredAt: string;
  readonly data?: Json;
}): McStateSlotUpdate {
  const { decision, occurredAt, data } = input;
  return {
    key: decision.slot.key,
    title: decision.slot.title,
    mode: decision.slot.mode,
    text: decision.text,
    ttlMs: decision.slot.ttlMs,
    digest: decision.digest,
    emitSeq: decision.emitSeq,
    occurredAt,
    ...(data === undefined ? {} : { data }),
  };
}
