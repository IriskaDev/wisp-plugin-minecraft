/**
 * Cerebellum v2 Layer 5 · 渐进式 4 级脱困梯（`ProgressiveUnstuck`）。
 *
 * 四级升级阶梯（`UnstuckTier`）：
 *   1. `micro_turn`：微调偏航与轻量侧向/前向步进，摆脱墙角/门框/台阶沿轻微卡碰；
 *   2. `door_or_blacklist_retry`：排查近距未开启的木门 / 栅栏门并尝试推开，或对阻塞目标记入
 *      `SpatialBlacklistLike` 触发上层重规划（禁开铁门）；
 *   3. `shimmy_foliage`：在 `DigSafetyEvaluator`、`ProtectedZones` 与 `allowWorldMutation` 放行下
 *      清理挡路低风险自然植物（树叶/藤蔓/草丛/浅雪/蜘蛛网），或沿安全干地侧移绕过；
 *   4. `escape_pit_or_wander`：若当前实处水中则交由 `WaterEscapeMachine` 脱困；
 *      若 `isTrappedInPit` 成立且允许世界变更则调用受控 `escapePit`；否则经 `findSafeSpotAround`
 *      在活动半径内择机移动到安全开阔落点。
 *
 * 全程每 <= 50ms 切片复查 `checkAlive()` 与 `AbortSignal`，急停/中止瞬间释放全部控制态。
 */

import {
  escapePit,
  isTrappedInPit,
  type PitEscapeHooks,
} from '../../primitives/pit-escape.js';
import {
  lookAtWithTimeoutGuard,
  runWithTimeoutAndAbort,
} from '../../primitives/timeout-guard.js';
import {
  digBlock,
  findSafeSpotAround,
  HAZARDOUS_MOVE_BLOCKS,
  isDoorBlockName,
  isFenceGateBlockName,
  isRedstoneOnlyDoorName,
  readBlockOpenState,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
} from '../../primitives/world.js';
import { normalizeMcBlockName } from '../../runtime/supervisor.js';
import { BlockSemanticsAdapter } from '../adapter/index.js';
import { DigSafetyEvaluator } from '../safety/index.js';
import type {
  BlockSemanticsAdapterLike,
  BuildingProtectionClassifierLike,
  DigSafetyEvaluatorLike,
  ProtectedZoneRegistryLike,
  SpatialBlacklistLike,
  UnstuckTier,
  Vec3Like,
} from '../types.js';
import { computeAdjacentSignature } from './spatial-blacklist.js';
import { WaterEscapeMachine, type WaterEscapeHooks } from './water-escape.js';

export const UNSTUCK_TIER_ORDER: readonly UnstuckTier[] = [
  'micro_turn',
  'door_or_blacklist_retry',
  'shimmy_foliage',
  'escape_pit_or_wander',
];

const UNSTUCK_SLICE_MS = 50;
const PROGRESS_MOVE_RESET_THRESHOLD = 1.0;

const CLEARABLE_FOLIAGE_EXACT: ReadonlySet<string> = new Set([
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'vine',
  'glow_lichen',
  'cobweb',
  'web',
  'snow',
  'bamboo',
  'sugar_cane',
  'sweet_berry_bush',
]);

const CONTROL_KEYS: readonly string[] = [
  'forward',
  'back',
  'left',
  'right',
  'jump',
  'sprint',
  'sneak',
];

export interface UnstuckGuardResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly detail?: string;
}

export interface UnstuckContext {
  readonly checkAlive: () => { readonly ok: boolean; readonly reason?: string };
  readonly remainingMs: number;
  readonly now?: number;
  readonly signal?: AbortSignal;
}

export interface UnstuckStepInput {
  readonly targetPosition?: BlockPos | null;
  readonly failedTarget?: {
    readonly dimension?: string;
    readonly pos?: BlockPos | null;
    readonly entityHandle?: string | null;
    readonly toolTier?: number;
    readonly reason?: string;
  } | null;
  readonly allowWorldMutation?: boolean;
  readonly allowFenceGates?: boolean;
  readonly dimension?: string;
  readonly isSelfPlaced?: (pos: BlockPos, blockName?: string | null) => boolean;
}

export interface UnstuckHooks {
  readonly checkWithinAutonomyRadius?: (pos: BlockPos) => UnstuckGuardResult;
  readonly checkDigAllowed?: (pos: BlockPos, blockName: string | null) => UnstuckGuardResult;
  readonly checkPlaceAllowed?: (pos: BlockPos) => UnstuckGuardResult;
  readonly openDoor?: (pos: BlockPos, block: McBlockView) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly digBlock?: (pos: BlockPos, block: McBlockView) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly pitEscapeHooks?: PitEscapeHooks;
  readonly waterEscapeHooks?: WaterEscapeHooks;
  readonly onProgress?: () => void;
  readonly onTriggerReplan?: (reason: string) => void;
}

export interface UnstuckStepReport {
  readonly tier: UnstuckTier;
  readonly outcome: 'success' | 'failure' | 'interrupted' | 'invalidated';
  readonly progressed: boolean;
  readonly action: string;
  readonly reason?: string;
  readonly movedBlocks: number;
  readonly blacklisted?: boolean;
  readonly nextTierIndex: number;
  readonly elapsedMs: number;
}

export interface ProgressiveUnstuckOptions {
  readonly semanticsAdapter?: BlockSemanticsAdapterLike;
  readonly safetyEvaluator?: DigSafetyEvaluatorLike & {
    readonly zones?: ProtectedZoneRegistryLike;
    readonly buildingClassifier?: BuildingProtectionClassifierLike;
  };
  readonly zones?: ProtectedZoneRegistryLike;
  readonly blacklist?: SpatialBlacklistLike;
  readonly waterEscape?: WaterEscapeMachine;
  readonly now?: () => number;
}

function sleepSlice(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      clearTimeout(timer);
      finish();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function readSelfPos(bot: McBotLike): Vec3Like | null {
  const pos = bot.entity?.position;
  if (
    pos === null ||
    pos === undefined ||
    !Number.isFinite(pos.x) ||
    !Number.isFinite(pos.y) ||
    !Number.isFinite(pos.z)
  ) {
    return null;
  }
  return { x: pos.x, y: pos.y, z: pos.z };
}

function readEntityYaw(bot: McBotLike): number {
  const raw = bot.entity !== null ? Reflect.get(bot.entity as object, 'yaw') : undefined;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function safeBlockAt(bot: McBotLike, pos: BlockPos): McBlockView | null {
  if (typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(toVec3(bot, pos)) ?? null;
  } catch {
    return null;
  }
}

function releaseControls(bot: McBotLike): void {
  if (typeof bot.setControlState === 'function') {
    for (const ctrl of CONTROL_KEYS) {
      try {
        bot.setControlState(ctrl, false);
      } catch {
        /* ignore */
      }
    }
  }
  if (typeof bot.clearControlStates === 'function') {
    try {
      bot.clearControlStates();
    } catch {
      /* ignore */
    }
  }
}

function isClearableFoliageName(name: string): boolean {
  return (
    CLEARABLE_FOLIAGE_EXACT.has(name) ||
    name.endsWith('_leaves') ||
    name.endsWith('_sapling')
  );
}

/**
 * 渐进式 4 级脱困梯实现。
 */
export class ProgressiveUnstuck {
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly #safety: DigSafetyEvaluatorLike & {
    readonly zones?: ProtectedZoneRegistryLike;
    readonly buildingClassifier?: BuildingProtectionClassifierLike;
  };
  readonly #zones: ProtectedZoneRegistryLike | null;
  readonly #blacklist: SpatialBlacklistLike | null;
  readonly #waterEscape: WaterEscapeMachine;
  readonly #now: () => number;

  #tierIndex = 0;
  #attemptCount = 0;
  #lastAttemptPos: Vec3Like | null = null;

  constructor(options: ProgressiveUnstuckOptions = {}) {
    this.#adapter = options.semanticsAdapter ?? new BlockSemanticsAdapter();
    this.#safety =
      options.safetyEvaluator ??
      new DigSafetyEvaluator({
        adapter: this.#adapter,
        ...(options.zones !== undefined ? { zones: options.zones } : {}),
      });
    this.#zones = options.zones ?? this.#safety.zones ?? null;
    this.#blacklist = options.blacklist ?? null;
    this.#waterEscape =
      options.waterEscape ??
      new WaterEscapeMachine({
        semanticsAdapter: this.#adapter,
        safetyEvaluator: this.#safety,
        ...(this.#zones !== null ? { zones: this.#zones } : {}),
      });
    this.#now = options.now ?? (() => Date.now());
  }

  get currentTier(): UnstuckTier {
    return UNSTUCK_TIER_ORDER[Math.min(this.#tierIndex, UNSTUCK_TIER_ORDER.length - 1)]!;
  }

  get currentTierIndex(): number {
    return this.#tierIndex;
  }

  /** 收到有效位移或外部进度通知后复位升级阶梯至 Tier 1 (`micro_turn`)。 */
  reset(): void {
    this.#tierIndex = 0;
    this.#attemptCount = 0;
    this.#lastAttemptPos = null;
  }

  /** 若坐标相对上次脱困起点已明显脱离，自动复位升级阶梯。 */
  syncPosition(pos: Vec3Like | null): void {
    if (pos === null || this.#lastAttemptPos === null) return;
    const d = Math.hypot(pos.x - this.#lastAttemptPos.x, pos.z - this.#lastAttemptPos.z);
    if (d >= PROGRESS_MOVE_RESET_THRESHOLD) {
      this.reset();
    }
  }

  /** 按当前升级阶梯执行下一级脱困，并在未推进时自动递增到下一级。 */
  async runNextTier(
    bot: McBotLike,
    ctx: UnstuckContext,
    input: UnstuckStepInput = {},
    hooks: UnstuckHooks = {},
  ): Promise<UnstuckStepReport> {
    const pos = readSelfPos(bot);
    this.syncPosition(pos);

    const tier = this.currentTier;
    const report = await this.runTier(tier, bot, ctx, input, hooks);

    if (report.outcome === 'interrupted' || report.outcome === 'invalidated') {
      return report;
    }
    if (report.progressed) {
      this.reset();
      return { ...report, nextTierIndex: this.#tierIndex };
    }

    if (this.#tierIndex < UNSTUCK_TIER_ORDER.length - 1) {
      this.#tierIndex += 1;
    }
    return { ...report, nextTierIndex: this.#tierIndex };
  }

  /** 执行指定的某一脱困级别。 */
  async runTier(
    tier: UnstuckTier,
    bot: McBotLike,
    ctx: UnstuckContext,
    input: UnstuckStepInput = {},
    hooks: UnstuckHooks = {},
  ): Promise<UnstuckStepReport> {
    const startedAt = this.#now();
    const alive = ctx.checkAlive();
    if (ctx.signal?.aborted || !alive.ok) {
      return {
        tier,
        outcome: ctx.signal?.aborted ? 'interrupted' : 'invalidated',
        progressed: false,
        action: 'aborted',
        reason: alive.ok ? '被中断' : (alive.reason ?? '急停'),
        movedBlocks: 0,
        nextTierIndex: this.#tierIndex,
        elapsedMs: 0,
      };
    }

    const startPos = readSelfPos(bot);
    if (startPos === null) {
      return {
        tier,
        outcome: 'failure',
        progressed: false,
        action: 'missing_position',
        reason: '本体位置未知',
        movedBlocks: 0,
        nextTierIndex: this.#tierIndex,
        elapsedMs: Math.max(0, this.#now() - startedAt),
      };
    }

    this.#lastAttemptPos = startPos;
    this.#attemptCount += 1;
    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.max(50, ctx.remainingMs) : 2500;
    const deadlineMs = startedAt + budgetMs;

    switch (tier) {
      case 'micro_turn':
        return await this.#runMicroTurn(bot, startPos, ctx, deadlineMs, startedAt, hooks);
      case 'door_or_blacklist_retry':
        return await this.#runDoorOrBlacklistRetry(
          bot,
          startPos,
          ctx,
          deadlineMs,
          startedAt,
          input,
          hooks,
        );
      case 'shimmy_foliage':
        return await this.#runShimmyFoliage(
          bot,
          startPos,
          ctx,
          deadlineMs,
          startedAt,
          input,
          hooks,
        );
      case 'escape_pit_or_wander':
        return await this.#runEscapePitOrWander(
          bot,
          startPos,
          ctx,
          deadlineMs,
          startedAt,
          input,
          hooks,
        );
    }
  }

  async #runMicroTurn(
    bot: McBotLike,
    startPos: Vec3Like,
    ctx: UnstuckContext,
    deadlineMs: number,
    startedAt: number,
    hooks: UnstuckHooks,
  ): Promise<UnstuckStepReport> {
    const baseYaw = readEntityYaw(bot);
    const sign = this.#attemptCount % 2 === 0 ? 1 : -1;
    const candidateOffsets = [sign * 0.45, -sign * 0.65, sign * 1.1, Math.PI];

    let chosenYaw = baseYaw + sign * 0.45;
    let chosenStrafe: 'left' | 'right' = sign > 0 ? 'right' : 'left';

    for (const deltaYaw of candidateOffsets) {
      const testYaw = baseYaw + deltaYaw;
      const ux = -Math.sin(testYaw);
      const uz = -Math.cos(testYaw);
      const probeX = startPos.x + ux * 0.9;
      const probeZ = startPos.z + uz * 0.9;
      const probeCell: BlockPos = {
        x: Math.floor(probeX),
        y: Math.floor(startPos.y),
        z: Math.floor(probeZ),
      };
      if (!this.#isCellSafeStep(bot, probeCell, hooks)) continue;
      chosenYaw = testYaw;
      chosenStrafe = deltaYaw >= 0 ? 'right' : 'left';
      break;
    }

    try {
      if (typeof bot.look === 'function') {
        await bot.look(chosenYaw, 0, true).catch(() => {});
      }
      const postLook = ctx.checkAlive();
      if (ctx.signal?.aborted || !postLook.ok) {
        return this.#abortedReport('micro_turn', postLook.reason, startedAt);
      }

      bot.setControlState?.(chosenStrafe, true);
      bot.setControlState?.('forward', true);

      const stepDeadline = Math.min(deadlineMs, this.#now() + 250);
      while (this.#now() < stepDeadline) {
        await sleepSlice(
          Math.min(UNSTUCK_SLICE_MS, Math.max(1, stepDeadline - this.#now())),
          ctx.signal,
        );
        const still = ctx.checkAlive();
        if (ctx.signal?.aborted || !still.ok) {
          return this.#abortedReport('micro_turn', still.reason, startedAt);
        }
      }
    } finally {
      releaseControls(bot);
    }

    const endPos = readSelfPos(bot) ?? startPos;
    const movedBlocks = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
    const progressed = movedBlocks >= 0.25;
    if (progressed) hooks.onProgress?.();

    return {
      tier: 'micro_turn',
      outcome: progressed ? 'success' : 'failure',
      progressed,
      action: 'micro_turn',
      ...(progressed ? {} : { reason: 'micro_turn_no_progress' }),
      movedBlocks: Number(movedBlocks.toFixed(2)),
      nextTierIndex: this.#tierIndex,
      elapsedMs: Math.max(0, this.#now() - startedAt),
    };
  }

  async #runDoorOrBlacklistRetry(
    bot: McBotLike,
    startPos: Vec3Like,
    ctx: UnstuckContext,
    deadlineMs: number,
    startedAt: number,
    input: UnstuckStepInput,
    hooks: UnstuckHooks,
  ): Promise<UnstuckStepReport> {
    const fx = Math.floor(startPos.x);
    const fy = Math.floor(startPos.y);
    const fz = Math.floor(startPos.z);
    const dim = input.dimension ?? 'overworld';

    // 1. 优先搜索近距关闭且可手动开启的木门 / 栅栏门（绝不强开铁门）
    if (typeof bot.blockAt === 'function') {
      let bestDoor: { readonly pos: BlockPos; readonly block: McBlockView; readonly dist: number } | null = null;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -3; dx <= 3; dx += 1) {
          for (let dz = -3; dz <= 3; dz += 1) {
            const p: BlockPos = { x: fx + dx, y: fy + dy, z: fz + dz };
            if (hooks.checkWithinAutonomyRadius !== undefined) {
              if (!hooks.checkWithinAutonomyRadius(p).ok) continue;
            }
            const blk = safeBlockAt(bot, p);
            if (blk === null) continue;
            const norm = normalizeMcBlockName(blk.name);
            const isGate = isFenceGateBlockName(norm);
            if (!isDoorBlockName(norm) && !(isGate && input.allowFenceGates === true)) continue;
            if (isRedstoneOnlyDoorName(norm)) continue;
            if (readBlockOpenState(blk) === true) continue;
            const dist = Math.hypot(dx, dy, dz);
            if (dist > 3.6) continue;
            if (bestDoor === null || dist < bestDoor.dist) {
              bestDoor = { pos: p, block: blk, dist };
            }
          }
        }
      }

      if (bestDoor !== null) {
        try {
          if (typeof bot.lookAt === 'function') {
            const lookRes = await lookAtWithTimeoutGuard(
              bot,
              toVec3(bot, {
                x: bestDoor.pos.x + 0.5,
                y: bestDoor.pos.y + 0.5,
                z: bestDoor.pos.z + 0.5,
              }),
              ctx,
              800,
            );
            if (lookRes.interruptedReason !== null) {
              return this.#abortedReport('door_or_blacklist_retry', lookRes.interruptedReason, startedAt);
            }
          }
          const preOpen = ctx.checkAlive();
          if (ctx.signal?.aborted || !preOpen.ok) {
            return this.#abortedReport('door_or_blacklist_retry', preOpen.reason, startedAt);
          }

          let opened = false;
          if (hooks.openDoor !== undefined) {
            const res = await hooks.openDoor(bestDoor.pos, bestDoor.block);
            opened = res.ok;
          } else if (typeof bot.activateBlock === 'function') {
            const actFn = bot.activateBlock;
            const actRes = await runWithTimeoutAndAbort(
              () => actFn.call(bot, bestDoor.block),
              1_500,
              ctx,
            );
            if (!actRes.ok) {
              if (actRes.kind === 'interrupted') {
                return this.#abortedReport('door_or_blacklist_retry', actRes.reason, startedAt);
              }
            } else {
              const after = safeBlockAt(bot, bestDoor.pos);
              opened = readBlockOpenState(after) === true || after === null;
            }
          }

          const postOpen = ctx.checkAlive();
          if (ctx.signal?.aborted || !postOpen.ok) {
            return this.#abortedReport('door_or_blacklist_retry', postOpen.reason, startedAt);
          }

          if (opened) {
            this.#blacklist?.notifyBlockChanged(dim, bestDoor.pos);
            hooks.onProgress?.();
            hooks.onTriggerReplan?.('door_opened');
            return {
              tier: 'door_or_blacklist_retry',
              outcome: 'success',
              progressed: true,
              action: 'opened_blocking_door',
              movedBlocks: 0,
              nextTierIndex: this.#tierIndex,
              elapsedMs: Math.max(0, this.#now() - startedAt),
            };
          }
        } catch {
          /* 开门失败则继续尝试目标黑名单记账 */
        }
      }
    }

    // 2. 若无门可开且存在失败目标，登记空间黑名单并触发重规划
    let blacklisted = false;
    const failed = input.failedTarget;
    if (
      this.#blacklist !== null &&
      failed !== undefined &&
      failed !== null &&
      (failed.pos !== undefined || failed.entityHandle !== undefined)
    ) {
      const targetPos = failed.pos ?? null;
      const distSq =
        targetPos !== null
          ? (targetPos.x + 0.5 - startPos.x) ** 2 +
            (targetPos.y - startPos.y) ** 2 +
            (targetPos.z + 0.5 - startPos.z) ** 2
          : Infinity;
      const adjHash = targetPos !== null ? computeAdjacentSignature(bot, targetPos) : '';
      blacklisted = this.#blacklist.recordFailure({
        dimension: failed.dimension ?? dim,
        pos: targetPos,
        entityHandle: failed.entityHandle ?? null,
        currentDistSq: distSq,
        toolTier: failed.toolTier ?? 0,
        adjacentHash: adjHash,
        reason: failed.reason ?? 'unstuck_tier2_retry',
      });
      hooks.onTriggerReplan?.(blacklisted ? 'target_blacklisted' : 'target_retry');
      return {
        tier: 'door_or_blacklist_retry',
        outcome: 'success',
        progressed: false,
        action: blacklisted ? 'target_blacklisted_replan' : 'target_failure_recorded',
        movedBlocks: 0,
        blacklisted,
        nextTierIndex: this.#tierIndex,
        elapsedMs: Math.max(0, this.#now() - startedAt),
      };
    }

    // 3. 兜底：探测四邻安全开阔格试探移动一小步
    const stepMoved = await this.#stepTowardBestSafeNeighbor(
      bot,
      startPos,
      ctx,
      Math.min(deadlineMs, this.#now() + 250),
      hooks,
    );
    if (stepMoved.interruptedReason !== null) {
      return this.#abortedReport('door_or_blacklist_retry', stepMoved.interruptedReason, startedAt);
    }

    if (stepMoved.movedBlocks >= 0.25) {
      hooks.onProgress?.();
      return {
        tier: 'door_or_blacklist_retry',
        outcome: 'success',
        progressed: true,
        action: 'stepped_to_open_neighbor',
        movedBlocks: Number(stepMoved.movedBlocks.toFixed(2)),
        nextTierIndex: this.#tierIndex,
        elapsedMs: Math.max(0, this.#now() - startedAt),
      };
    }

    return {
      tier: 'door_or_blacklist_retry',
      outcome: 'failure',
      progressed: false,
      action: 'no_door_or_target',
      reason: 'door_or_blacklist_no_action',
      movedBlocks: Number(stepMoved.movedBlocks.toFixed(2)),
      nextTierIndex: this.#tierIndex,
      elapsedMs: Math.max(0, this.#now() - startedAt),
    };
  }

  async #runShimmyFoliage(
    bot: McBotLike,
    startPos: Vec3Like,
    ctx: UnstuckContext,
    deadlineMs: number,
    startedAt: number,
    input: UnstuckStepInput,
    hooks: UnstuckHooks,
  ): Promise<UnstuckStepReport> {
    const fx = Math.floor(startPos.x);
    const fy = Math.floor(startPos.y);
    const fz = Math.floor(startPos.z);
    const dim = input.dimension ?? 'overworld';
    const allowMutation = input.allowWorldMutation !== false;
    let clearedCount = 0;

    if (allowMutation && typeof bot.blockAt === 'function') {
      const candidates: BlockPos[] = [];
      for (const dy of [1, 0] as const) {
        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            if (Math.abs(dx) + Math.abs(dz) > 1) continue;
            candidates.push({ x: fx + dx, y: fy + dy, z: fz + dz });
          }
        }
      }

      for (const pos of candidates) {
        if (clearedCount >= 2 || this.#now() >= deadlineMs) break;
        const alive = ctx.checkAlive();
        if (ctx.signal?.aborted || !alive.ok) {
          return this.#abortedReport('shimmy_foliage', alive.reason, startedAt);
        }

        const blk = safeBlockAt(bot, pos);
        if (blk === null || !blk.diggable) continue;
        const norm = normalizeMcBlockName(blk.name);
        if (!isClearableFoliageName(norm)) continue;
        if (!this.#isFoliageDigAllowed(bot, pos, blk, startPos, input, hooks)) continue;

        const dugOk = await this.#digSafeBlock(bot, pos, blk, ctx, deadlineMs, hooks);
        if (dugOk.interruptedReason !== null) {
          return this.#abortedReport('shimmy_foliage', dugOk.interruptedReason, startedAt);
        }
        if (dugOk.ok) {
          clearedCount += 1;
          this.#blacklist?.notifyBlockChanged(dim, pos);
          hooks.onProgress?.();
        }
      }
    }

    const stepRes = await this.#stepTowardBestSafeNeighbor(
      bot,
      startPos,
      ctx,
      Math.min(deadlineMs, this.#now() + 300),
      hooks,
    );
    if (stepRes.interruptedReason !== null) {
      return this.#abortedReport('shimmy_foliage', stepRes.interruptedReason, startedAt);
    }

    const movedBlocks = stepRes.movedBlocks;
    const progressed = clearedCount > 0 || movedBlocks >= 0.25;
    if (progressed) hooks.onProgress?.();

    return {
      tier: 'shimmy_foliage',
      outcome: progressed ? 'success' : 'failure',
      progressed,
      action: clearedCount > 0 ? 'cleared_foliage_and_shimmied' : 'shimmied_sideways',
      ...(progressed ? {} : { reason: 'shimmy_foliage_blocked' }),
      movedBlocks: Number(movedBlocks.toFixed(2)),
      nextTierIndex: this.#tierIndex,
      elapsedMs: Math.max(0, this.#now() - startedAt),
    };
  }

  async #runEscapePitOrWander(
    bot: McBotLike,
    startPos: Vec3Like,
    ctx: UnstuckContext,
    deadlineMs: number,
    startedAt: number,
    input: UnstuckStepInput,
    hooks: UnstuckHooks,
  ): Promise<UnstuckStepReport> {
    const fx = Math.floor(startPos.x);
    const fy = Math.floor(startPos.y);
    const fz = Math.floor(startPos.z);
    const feetCell: BlockPos = { x: fx, y: fy, z: fz };
    const headCell: BlockPos = { x: fx, y: fy + 1, z: fz };

    const allowMutation = input.allowWorldMutation !== false;

    // 1. 若实处水中：交由 WaterEscapeMachine，绝不在水中垫方块
    const inWater =
      this.#waterEscape.isWaterLikeBlock(safeBlockAt(bot, feetCell)) ||
      this.#waterEscape.isWaterLikeBlock(safeBlockAt(bot, headCell));

    if (inWater) {
      const effectiveWaterHooks: WaterEscapeHooks = hooks.waterEscapeHooks ?? {
        ...(hooks.checkWithinAutonomyRadius !== undefined
          ? { checkWithinAutonomyRadius: hooks.checkWithinAutonomyRadius }
          : {}),
        checkDigAllowed: (pos, blockName) => {
          if (!allowMutation) {
            return {
              ok: false,
              reason: 'world_mutation_disabled',
              detail: '当前阶段禁止修改世界方块',
            };
          }
          if (this.#zones !== null && this.#zones.isProtected(pos)) {
            return {
              ok: false,
              reason: 'protected_zone',
              detail: '保护区内禁止破冰脱困',
            };
          }
          if (hooks.checkDigAllowed !== undefined) {
            return hooks.checkDigAllowed(pos, blockName);
          }
          return { ok: true };
        },
        ...(hooks.digBlock !== undefined ? { digBlock: hooks.digBlock } : {}),
      };
      const waterReport = await this.#waterEscape.escape(
        bot,
        {
          checkAlive: ctx.checkAlive,
          remainingMs: Math.max(50, deadlineMs - this.#now()),
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
        effectiveWaterHooks,
      );
      if (waterReport.outcome === 'interrupted' || waterReport.outcome === 'invalidated') {
        return this.#abortedReport('escape_pit_or_wander', waterReport.reason, startedAt);
      }
      const endPos = readSelfPos(bot) ?? startPos;
      const movedBlocks = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
      const progressed = waterReport.outcome === 'success' || movedBlocks >= 0.4;
      if (progressed) hooks.onProgress?.();
      return {
        tier: 'escape_pit_or_wander',
        outcome: progressed ? 'success' : 'failure',
        progressed,
        action: 'water_escape',
        ...(waterReport.reason !== undefined && !progressed ? { reason: waterReport.reason } : {}),
        movedBlocks: Number(movedBlocks.toFixed(2)),
        nextTierIndex: this.#tierIndex,
        elapsedMs: Math.max(0, this.#now() - startedAt),
      };
    }

    // 2. 若确认陷入封闭坑洞且允许世界变更：执行受控 escapePit
    if (allowMutation && isTrappedInPit(bot, startPos)) {
      const pitHooks: PitEscapeHooks = hooks.pitEscapeHooks ?? {
        checkDigAllowed: (pos, blockName) => {
          if (this.#zones !== null && this.#zones.isProtected(pos)) {
            return {
              ok: false,
              reason: 'protected_zone',
              detail: '保护区内禁止自动挖掘脱困',
            };
          }
          if (hooks.checkDigAllowed !== undefined) {
            const ext = hooks.checkDigAllowed(pos, blockName);
            if (!ext.ok) {
              return {
                ok: false,
                reason: ext.reason ?? 'protected_player_structure',
                detail: ext.detail ?? '被监管护栏拒绝',
              };
            }
          }
          if (hooks.checkWithinAutonomyRadius !== undefined) {
            const rad = hooks.checkWithinAutonomyRadius(pos);
            if (!rad.ok) {
              return {
                ok: false,
                reason: rad.reason ?? 'out_of_autonomy_radius',
                detail: rad.detail ?? '超出自主活动半径',
              };
            }
          }
          const selfNow = readSelfPos(bot);
          const dec = this.#safety.checkCanDig(bot, pos, {
            mode: 'explicit_dig',
            ...(selfNow !== null ? { selfPosition: selfNow } : {}),
            ...(input.isSelfPlaced !== undefined ? { isSelfPlaced: input.isSelfPlaced } : {}),
          });
          if (!dec.allowed) {
            return { ok: false, reason: dec.reason, detail: dec.detail };
          }
          return { ok: true };
        },
        checkPlaceAllowed: (pos) => {
          if (this.#zones !== null && this.#zones.isProtected(pos)) {
            return {
              ok: false,
              reason: 'protected_zone',
              detail: '保护区内禁止自动垫脚放置方块',
            };
          }
          if (hooks.checkPlaceAllowed !== undefined) {
            const ext = hooks.checkPlaceAllowed(pos);
            if (!ext.ok) {
              return {
                ok: false,
                reason: ext.reason ?? 'protected_zone',
                detail: ext.detail ?? '被监管护栏拒绝',
              };
            }
          }
          if (hooks.checkWithinAutonomyRadius !== undefined) {
            const rad = hooks.checkWithinAutonomyRadius(pos);
            if (!rad.ok) {
              return {
                ok: false,
                reason: rad.reason ?? 'out_of_autonomy_radius',
                detail: rad.detail ?? '超出自主活动半径',
              };
            }
          }
          return { ok: true };
        },
        ...(hooks.onProgress !== undefined ? { onProgress: hooks.onProgress } : {}),
      };

      const pitRes = await escapePit(bot, pitHooks)(
        {
          ...(input.targetPosition !== undefined && input.targetPosition !== null
            ? {
                targetPosition: {
                  x: input.targetPosition.x,
                  y: input.targetPosition.y,
                  z: input.targetPosition.z,
                },
              }
            : {}),
          maxPillars: 3,
          allowHarvest: true,
        },
        {
          checkAlive: ctx.checkAlive,
          remainingMs: Math.max(50, deadlineMs - this.#now()),
          now: this.#now(),
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
      );

      if (pitRes.outcome === 'interrupted' || pitRes.outcome === 'invalidated') {
        return this.#abortedReport('escape_pit_or_wander', pitRes.reason, startedAt);
      }
      const endPos = readSelfPos(bot) ?? startPos;
      const movedBlocks = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
      if (pitRes.outcome === 'success') {
        hooks.onProgress?.();
        return {
          tier: 'escape_pit_or_wander',
          outcome: 'success',
          progressed: true,
          action: 'escape_pit',
          movedBlocks: Number(movedBlocks.toFixed(2)),
          nextTierIndex: this.#tierIndex,
          elapsedMs: Math.max(0, this.#now() - startedAt),
        };
      }
    }

    // 3. 兜底安全漫步：在活动半径内择机移动到安全干地落点
    const safeSpot = findSafeSpotAround(bot, {
      around: startPos,
      selfPos: startPos,
      minRadius: 1.5,
      maxRadius: 5.5,
      avoidSelfRadius: 1.2,
      seed: this.#attemptCount,
      ...(hooks.checkWithinAutonomyRadius !== undefined
        ? { isWithinRadius: (p: BlockPos) => hooks.checkWithinAutonomyRadius!(p).ok }
        : {}),
    });

    if (safeSpot.found) {
      try {
        await this.#walkTowardPoint(
          bot,
          startPos,
          safeSpot.position,
          ctx,
          Math.min(deadlineMs, this.#now() + 600),
        );
      } catch {
        /* fallback below */
      }
      const postWalk = ctx.checkAlive();
      if (ctx.signal?.aborted || !postWalk.ok) {
        return this.#abortedReport('escape_pit_or_wander', postWalk.reason, startedAt);
      }
    } else {
      const fallbackStep = await this.#stepTowardBestSafeNeighbor(
        bot,
        startPos,
        ctx,
        Math.min(deadlineMs, this.#now() + 350),
        hooks,
      );
      if (fallbackStep.interruptedReason !== null) {
        return this.#abortedReport(
          'escape_pit_or_wander',
          fallbackStep.interruptedReason,
          startedAt,
        );
      }
    }

    const endPos = readSelfPos(bot) ?? startPos;
    const movedBlocks = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
    const progressed = movedBlocks >= 0.35;
    if (progressed) hooks.onProgress?.();

    return {
      tier: 'escape_pit_or_wander',
      outcome: progressed ? 'success' : 'failure',
      progressed,
      action: safeSpot.found ? 'wander_safe_spot' : 'wander_fallback_step',
      ...(progressed ? {} : { reason: 'unstuck_exhausted_no_progress' }),
      movedBlocks: Number(movedBlocks.toFixed(2)),
      nextTierIndex: this.#tierIndex,
      elapsedMs: Math.max(0, this.#now() - startedAt),
    };
  }

  #isFoliageDigAllowed(
    bot: McBotLike,
    pos: BlockPos,
    block: McBlockView,
    selfPos: Vec3Like,
    input: UnstuckStepInput,
    hooks: UnstuckHooks,
  ): boolean {
    if (this.#zones !== null && this.#zones.isProtected(pos)) {
      return false;
    }
    if (hooks.checkWithinAutonomyRadius !== undefined) {
      if (!hooks.checkWithinAutonomyRadius(pos).ok) return false;
    }
    if (hooks.checkDigAllowed !== undefined) {
      if (!hooks.checkDigAllowed(pos, block.name).ok) return false;
    }
    const dec = this.#safety.checkCanDig(bot, pos, {
      mode: 'explicit_dig',
      selfPosition: selfPos,
      allowFragileIceBreak: false,
      ...(input.isSelfPlaced !== undefined ? { isSelfPlaced: input.isSelfPlaced } : {}),
    });
    return dec.allowed;
  }

  async #digSafeBlock(
    bot: McBotLike,
    pos: BlockPos,
    block: McBlockView,
    ctx: UnstuckContext,
    deadlineMs: number,
    hooks: UnstuckHooks,
  ): Promise<{ readonly ok: boolean; readonly interruptedReason: string | null }> {
    const remaining = Math.max(50, deadlineMs - this.#now());
    if (hooks.digBlock !== undefined) {
      const res = await hooks.digBlock(pos, block).catch(() => ({ ok: false }));
      const post = ctx.checkAlive();
      if (ctx.signal?.aborted || !post.ok) {
        return { ok: false, interruptedReason: post.reason ?? '急停' };
      }
      return { ok: res.ok, interruptedReason: null };
    }

    const res = await digBlock(bot)(
      { digPos: { x: pos.x, y: pos.y, z: pos.z } },
      {
        checkAlive: () => {
          const c = ctx.checkAlive();
          return c.ok && !ctx.signal?.aborted
            ? { ok: true }
            : { ok: false, reason: c.ok ? '被中断' : (c.reason ?? '急停') };
        },
        remainingMs: remaining,
        now: this.#now(),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      },
    );
    if (res.outcome === 'interrupted' || res.outcome === 'invalidated') {
      return { ok: false, interruptedReason: res.reason };
    }
    return { ok: res.outcome === 'success', interruptedReason: null };
  }

  #isCellSafeStep(
    bot: McBotLike,
    cell: BlockPos,
    hooks: UnstuckHooks,
    allowWaterFallback = false,
  ): boolean {
    if (hooks.checkWithinAutonomyRadius !== undefined) {
      if (!hooks.checkWithinAutonomyRadius({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }).ok) {
        return false;
      }
    }
    if (typeof bot.blockAt !== 'function') return true;
    const feet = this.#adapter.readAt(bot, cell);
    const head = this.#adapter.readAt(bot, { x: cell.x, y: cell.y + 1, z: cell.z });
    if (feet.block === null || head.block === null) return false;
    const feetWaterOk = allowWaterFallback && feet.semantics.isSwimmableWater;
    if (
      feet.semantics.isLavaFire ||
      HAZARDOUS_MOVE_BLOCKS.has(feet.semantics.name) ||
      (!feetWaterOk && (feet.semantics.isWaterLike || !feet.semantics.isPassable))
    ) {
      return false;
    }
    if (
      head.semantics.isLavaFire ||
      head.semantics.isWaterLike ||
      HAZARDOUS_MOVE_BLOCKS.has(head.semantics.name) ||
      !head.semantics.isPassable
    ) {
      return false;
    }
    const floor1 = this.#adapter.readAt(bot, { x: cell.x, y: cell.y - 1, z: cell.z });
    const floor2 = this.#adapter.readAt(bot, { x: cell.x, y: cell.y - 2, z: cell.z });
    const floor1Stand =
      floor1.block !== null &&
      floor1.semantics.isStandable &&
      !floor1.semantics.isLavaFire &&
      (allowWaterFallback || !floor1.semantics.isWaterLike);
    const floor2Stand =
      floor1.block !== null &&
      floor1.semantics.isPassable &&
      !floor1.semantics.isLavaFire &&
      !floor1.semantics.isWaterLike &&
      floor2.block !== null &&
      floor2.semantics.isStandable &&
      !floor2.semantics.isLavaFire &&
      !floor2.semantics.isWaterLike;
    return floor1Stand || floor2Stand;
  }

  async #stepTowardBestSafeNeighbor(
    bot: McBotLike,
    startPos: Vec3Like,
    ctx: UnstuckContext,
    stepDeadlineMs: number,
    hooks: UnstuckHooks,
  ): Promise<{ readonly interruptedReason: string | null; readonly movedBlocks: number }> {
    const fx = Math.floor(startPos.x);
    const fy = Math.floor(startPos.y);
    const fz = Math.floor(startPos.z);
    const dirs: readonly (readonly [number, number])[] = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];

    let targetCenter: Vec3Like | null = null;
    for (let i = 0; i < dirs.length; i += 1) {
      const [dx, dz] = dirs[(i + this.#attemptCount) % dirs.length]!;
      const cell: BlockPos = { x: fx + dx, y: fy, z: fz + dz };
      if (this.#isCellSafeStep(bot, cell, hooks, false)) {
        targetCenter = { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 };
        break;
      }
    }
    if (targetCenter === null) {
      const headClear =
        typeof bot.blockAt !== 'function' ||
        (() => {
          const r = this.#adapter.readAt(bot, { x: fx, y: fy + 2, z: fz });
          return r.block !== null && r.semantics.isPassable && !r.semantics.isLavaFire;
        })();
      if (headClear) {
        for (let i = 0; i < dirs.length; i += 1) {
          const [dx, dz] = dirs[(i + this.#attemptCount) % dirs.length]!;
          const upCell: BlockPos = { x: fx + dx, y: fy + 1, z: fz + dz };
          if (this.#isCellSafeStep(bot, upCell, hooks, false)) {
            targetCenter = { x: upCell.x + 0.5, y: upCell.y, z: upCell.z + 0.5 };
            break;
          }
        }
      }
    }
    if (targetCenter === null) {
      for (let i = 0; i < dirs.length; i += 1) {
        const [dx, dz] = dirs[(i + this.#attemptCount) % dirs.length]!;
        const waterCell: BlockPos = { x: fx + dx, y: fy, z: fz + dz };
        if (this.#isCellSafeStep(bot, waterCell, hooks, true)) {
          targetCenter = { x: waterCell.x + 0.5, y: waterCell.y, z: waterCell.z + 0.5 };
          break;
        }
      }
    }

    if (targetCenter !== null) {
      await this.#walkTowardPoint(bot, startPos, targetCenter, ctx, stepDeadlineMs);
    }

    const post = ctx.checkAlive();
    if (ctx.signal?.aborted || !post.ok) {
      return { interruptedReason: post.ok ? '被中断' : (post.reason ?? '急停'), movedBlocks: 0 };
    }
    const endPos = readSelfPos(bot) ?? startPos;
    return {
      interruptedReason: null,
      movedBlocks: Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z),
    };
  }

  async #walkTowardPoint(
    bot: McBotLike,
    startPos: Vec3Like,
    target: Vec3Like,
    ctx: UnstuckContext,
    deadlineMs: number,
  ): Promise<void> {
    const dx = target.x - startPos.x;
    const dz = target.z - startPos.z;
    if (Math.hypot(dx, dz) <= 1e-4) return;
    const yaw = Math.atan2(-dx, -dz);
    const needJump = target.y > startPos.y + 0.35;
    try {
      if (typeof bot.look === 'function') {
        await bot.look(yaw, 0, true).catch(() => {});
      }
      if (ctx.signal?.aborted || !ctx.checkAlive().ok) return;

      bot.setControlState?.('forward', true);
      if (needJump) {
        bot.setControlState?.('jump', true);
      }
      while (this.#now() < deadlineMs) {
        await sleepSlice(
          Math.min(UNSTUCK_SLICE_MS, Math.max(1, deadlineMs - this.#now())),
          ctx.signal,
        );
        const still = ctx.checkAlive();
        if (ctx.signal?.aborted || !still.ok) break;
        const cur = readSelfPos(bot);
        if (cur !== null && Math.hypot(target.x - cur.x, target.z - cur.z) <= 0.35) {
          break;
        }
      }
    } finally {
      releaseControls(bot);
    }
  }

  #abortedReport(
    tier: UnstuckTier,
    reason: string | undefined,
    startedAt: number,
  ): UnstuckStepReport {
    return {
      tier,
      outcome: 'interrupted',
      progressed: false,
      action: 'interrupted',
      reason: reason ?? '急停',
      movedBlocks: 0,
      nextTierIndex: this.#tierIndex,
      elapsedMs: Math.max(0, this.#now() - startedAt),
    };
  }
}
