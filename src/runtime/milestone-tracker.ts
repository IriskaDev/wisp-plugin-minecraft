/**
 * 静默高显著生存里程碑跟踪与发送器（allowSilence: true 唤醒防抖与边界守卫）。
 *
 * 覆盖 3 类运行时状态里程碑 + 1 类入夜里程碑（`world.dusk` 由叙事采样桥接调用）：
 *   1. `survival.empty_kit`：出生/复活稳定后仍空手且无镐子与防身武器；
 *   2. `goal.step_finished`：关键生存任务（如 `ensure_tools` / `craft_item` / `smelt_item` 等）取得实质进展；
 *   3. `player.in_combat`：主人交战触发；
 *   4. `world.dusk`：白天切入黄昏预警。
 */

import type { Json as ApiJson } from '@wisp/plugin-api';
import {
  clampMcCodepoints,
  formatMcBehaviorLabel,
  formatMcReadableName,
} from '../perception/narrative.js';
import { selectBestWeapon } from '../primitives/combat-readiness.js';
import type { InventorySummary } from '../primitives/tool-strategy.js';
import type { BehaviorRunStatus } from '../sandbox/index.js';

export type SilentMilestoneCategory =
  | 'survival.empty_kit'
  | 'goal.step_finished'
  | 'world.dusk'
  | 'world.dawn'
  | 'world.insomnia'
  | 'player.in_combat';

export const MILESTONE_GOAL_TASKS = new Set([
  'ensure_tools',
  'smelt_item',
  'craft_item',
  'place_utility',
  'sleep_in_bed',
  'build_temp_shelter',
]);

function defaultMilestoneCoalesceKey(category: SilentMilestoneCategory): string {
  switch (category) {
    case 'survival.empty_kit':
      return 'mc:obs:empty-kit';
    case 'world.dusk':
      return 'mc:obs:world-dusk';
    case 'world.dawn':
      return 'mc:obs:world-dawn';
    case 'world.insomnia':
      return 'mc:obs:world-insomnia';
    case 'player.in_combat':
      return 'mc:obs:player-combat';
    case 'goal.step_finished':
      return 'mc:obs:goal-step-finished';
  }
}

export interface MilestoneEmitPayload {
  readonly kind: 'narrative';
  readonly sourceActorId: string | null;
  readonly content: string;
  readonly occurredAtMs: number;
  readonly meta: Readonly<Record<string, ApiJson>>;
}

export interface MilestoneTrackerDeps {
  readonly entityId: string;
  readonly emptyKitSettleMs: number;
  readonly isOperational: () => boolean;
  readonly emitObservation: (event: MilestoneEmitPayload) => void;
}

export class MilestoneTracker {
  readonly #deps: MilestoneTrackerDeps;
  #spawnSettledAtMs: number | null = null;
  #lastEmptyKitWakeAtMs = Number.NEGATIVE_INFINITY;
  #lastToolBrokeAtMs = Number.NEGATIVE_INFINITY;
  #lastShelterMilestoneAtMs = Number.NEGATIVE_INFINITY;
  #emptyKitEmitCount = 0;
  readonly #lastGoalMilestoneAtMs = new Map<string, number>();

  constructor(deps: MilestoneTrackerDeps) {
    this.#deps = deps;
  }

  noteSpawnSettled(nowMs: number): void {
    if (this.#spawnSettledAtMs === null) {
      this.#spawnSettledAtMs = nowMs;
    }
  }

  noteToolBroke(nowMs: number): void {
    this.#lastToolBrokeAtMs = nowMs;
  }

  resetForRespawn(nowMs: number): void {
    this.#spawnSettledAtMs = nowMs;
    this.#lastEmptyKitWakeAtMs = Number.NEGATIVE_INFINITY;
    this.#lastToolBrokeAtMs = Number.NEGATIVE_INFINITY;
    this.#lastShelterMilestoneAtMs = Number.NEGATIVE_INFINITY;
    this.#emptyKitEmitCount = 0;
    this.#lastGoalMilestoneAtMs.clear();
  }

  clear(): void {
    this.#spawnSettledAtMs = null;
    this.#lastEmptyKitWakeAtMs = Number.NEGATIVE_INFINITY;
    this.#lastToolBrokeAtMs = Number.NEGATIVE_INFINITY;
    this.#lastShelterMilestoneAtMs = Number.NEGATIVE_INFINITY;
    this.#emptyKitEmitCount = 0;
    this.#lastGoalMilestoneAtMs.clear();
  }

  emitSilentMilestone(params: {
    readonly category: SilentMilestoneCategory;
    readonly content: string;
    readonly nowMs: number;
    readonly eventKey: string;
    readonly sourceActorId?: string | null;
    readonly extraMeta?: Readonly<Record<string, ApiJson>>;
  }): void {
    if (!this.#deps.isOperational()) return;
    const nowMs = Number.isFinite(params.nowMs) ? Math.max(0, Math.trunc(params.nowMs)) : Date.now();
    this.#deps.emitObservation({
      kind: 'narrative',
      sourceActorId: params.sourceActorId ?? null,
      content: params.content,
      occurredAtMs: nowMs,
      meta: {
        channel: 'minecraft',
        category: params.category,
        milestone: true,
        salience: 'high',
        memoryHint: 'milestone',
        eventKey: params.eventKey,
        coalesceKey: defaultMilestoneCoalesceKey(params.category),
        expiresAtMs: nowMs + 45_000,
        ...(params.extraMeta ?? {}),
      },
    });
  }

  maybeEmitEmptyKit(inv: InventorySummary | null, nowMs: number): void {
    if (!this.#deps.isOperational()) return;
    if (this.#spawnSettledAtMs === null) return;
    if (nowMs - this.#spawnSettledAtMs < this.#deps.emptyKitSettleMs) return;
    if (nowMs - this.#lastEmptyKitWakeAtMs < 180_000) return;
    if (nowMs - this.#lastToolBrokeAtMs < 30_000) return;
    if (inv === null) return;

    const hasPickaxe = inv.tools.some((t) => t.category === 'pickaxe');
    const bestWeapon = selectBestWeapon(inv.heldItemName, inv.items);
    const hasSwordOrAxe = inv.tools.some((t) => t.category === 'sword' || t.category === 'axe');
    if (hasPickaxe || bestWeapon.weaponTier > 0 || hasSwordOrAxe) return;

    this.#lastEmptyKitWakeAtMs = nowMs;
    this.emitSilentMilestone({
      category: 'survival.empty_kit',
      content: '[Minecraft] 当前随身物品中无镐类工具与近战武器。',
      nowMs,
      eventKey: `narrative:${this.#deps.entityId}:survival.empty_kit:${nowMs}`,
    });
  }

  maybeEmitGoalFinished(input: {
    readonly behaviorName: string;
    readonly status: BehaviorRunStatus;
    readonly activityState: string;
    readonly rolledBackReason: string | null;
    readonly outObj: Record<string, unknown>;
    readonly nowMs: number;
    readonly extraMeta?: Readonly<Record<string, ApiJson>>;
  }): boolean {
    const { behaviorName, status, activityState, rolledBackReason, outObj, nowMs, extraMeta } = input;
    if (
      rolledBackReason !== null ||
      status !== 'completed' ||
      activityState !== 'succeeded' ||
      !MILESTONE_GOAL_TASKS.has(behaviorName)
    ) {
      return false;
    }
    if (!this.#deps.isOperational()) return false;

    // 多人等候其他玩家入睡时 sleep_in_bed 已由 needsPlayerAction 提醒，不重复发完成里程碑
    if (
      behaviorName === 'sleep_in_bed' &&
      outObj['status'] === 'sleeping_waiting_other_players'
    ) {
      return false;
    }

    const lastAt = this.#lastGoalMilestoneAtMs.get(behaviorName) ?? Number.NEGATIVE_INFINITY;
    if (nowMs - lastAt < 8_000) return false;

    let content: string | null = null;
    if (behaviorName === 'ensure_tools') {
      const crafted = Array.isArray(outObj['crafted']) ? outObj['crafted'].slice(0, 8) : [];
      if (crafted.length === 0) return false;
      const craftedLabels = crafted
        .map((c) => {
          if (c === null || typeof c !== 'object' || Array.isArray(c)) return null;
          const rawItem = (c as Record<string, unknown>)['itemName'];
          if (typeof rawItem !== 'string' || rawItem.trim() === '') return null;
          const label = clampMcCodepoints(formatMcReadableName(rawItem, 'item'), 24);
          return label !== '' ? label : null;
        })
        .filter((s): s is string => s !== null);
      const shieldNote = outObj['equippedShield'] === true ? '（已将盾牌装备到副手）' : '';
      content =
        craftedLabels.length > 0
          ? `[Minecraft] 刚完成基础工具与防身装备准备：${craftedLabels.join('、')}${shieldNote}。`
          : '[Minecraft] 刚完成一轮基础工具与防身装备升级。';
    } else if (behaviorName === 'craft_item') {
      if (outObj['outcome'] !== 'success') return false;
      const rawItem = typeof outObj['itemName'] === 'string' ? outObj['itemName'] : '';
      const rawCount = outObj['craftedCount'];
      const count =
        typeof rawCount === 'number' && Number.isSafeInteger(rawCount) && rawCount > 0 && rawCount <= 9999
          ? rawCount
          : 1;
      const label =
        rawItem.trim() !== ''
          ? clampMcCodepoints(formatMcReadableName(rawItem, 'item'), 24) || '物品'
          : '物品';
      content = `[Minecraft] 已经合成好 ${label}${count > 1 ? `×${count}` : ''}。`;
    } else if (behaviorName === 'smelt_item') {
      const rawSmelted = outObj['smeltedCount'];
      if (typeof rawSmelted !== 'number' || !Number.isSafeInteger(rawSmelted) || rawSmelted <= 0 || rawSmelted > 9999) {
        return false;
      }
      const rawOut = typeof outObj['outputItem'] === 'string' ? outObj['outputItem'] : '';
      const label =
        rawOut.trim() !== ''
          ? clampMcCodepoints(formatMcReadableName(rawOut, 'item'), 24) || '成品'
          : '成品';
      content = `[Minecraft] 熔炉已经烧好并取出 ${label}×${rawSmelted}。`;
    } else if (behaviorName === 'build_temp_shelter') {
      if (outObj['outcome'] === 'noop' || outObj['tier'] === 'L1_existing_shelter') return false;
      const rawPos = outObj['position'];
      const pObj =
        rawPos !== null && typeof rawPos === 'object' && !Array.isArray(rawPos)
          ? (rawPos as Record<string, unknown>)
          : null;
      const px = pObj && typeof pObj['x'] === 'number' && Number.isFinite(pObj['x']) ? Math.floor(pObj['x']) : null;
      const py = pObj && typeof pObj['y'] === 'number' && Number.isFinite(pObj['y']) ? Math.floor(pObj['y']) : null;
      const pz = pObj && typeof pObj['z'] === 'number' && Number.isFinite(pObj['z']) ? Math.floor(pObj['z']) : null;
      const coordText = px !== null && py !== null && pz !== null ? ` (${px}, ${py}, ${pz})` : '';
      content = `[Minecraft] 刚在${coordText || '安全地点'}搭好一间临时庇护所暂避（后续搬家或拆除后会同步更新世界笔记）。`;
      this.#lastShelterMilestoneAtMs = nowMs;
    } else {
      if (outObj['outcome'] === 'noop') return false;
      const behaviorLabel = clampMcCodepoints(formatMcBehaviorLabel(behaviorName), 24) || '任务';
      content = `[Minecraft] 已经顺利完成「${behaviorLabel}」。`;
    }

    if (content === null) return false;
    this.#lastGoalMilestoneAtMs.set(behaviorName, nowMs);
    this.emitSilentMilestone({
      category: 'goal.step_finished',
      content,
      nowMs,
      eventKey: `narrative:${this.#deps.entityId}:goal.step_finished:${behaviorName}:${nowMs}`,
      extraMeta: {
        behaviorName,
        wakeReason: 'task-finished',
        ...(extraMeta ?? {}),
      },
    });
    return true;
  }

  /** 手搭围出封闭庇护所或升级为正式新家时，发一次高显著过程记忆事件（60s 防抖）。 */
  maybeEmitShelterBuiltMilestone(
    pos: { readonly x: number; readonly y: number; readonly z: number },
    kind: 'temp_shelter' | 'home',
    nowMs: number,
  ): boolean {
    if (!this.#deps.isOperational()) return false;
    if (nowMs - this.#lastShelterMilestoneAtMs < 60_000) return false;
    this.#lastShelterMilestoneAtMs = nowMs;
    const x = Math.floor(pos.x);
    const y = Math.floor(pos.y);
    const z = Math.floor(pos.z);
    const content =
      kind === 'home'
        ? `[Minecraft] 已经安顿好了正式新家 (${x}, ${y}, ${z})（位置变化或搬家时会同步更新世界笔记）。`
        : `[Minecraft] 刚在 (${x}, ${y}, ${z}) 亲手围好了一处封闭庇护所暂避（后续搬家或拆毁时会同步清理世界笔记）。`;
    this.emitSilentMilestone({
      category: 'goal.step_finished',
      content,
      nowMs,
      eventKey: `narrative:${this.#deps.entityId}:shelter.${kind}:${x}_${y}_${z}:${nowMs}`,
    });
    return true;
  }
}
