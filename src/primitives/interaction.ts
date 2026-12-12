/**
 * 受控物品递交、方块交互（开关门/开关）与过夜休眠原语。
 *
 * 硬约束：
 *   1. 禁止使用 `as never`（满足 `check-boundaries.mjs` 第二条检查）；
 *   2. 门交互采用显式白名单：允许木门/1.21.1 铜门及新品种木门/栅栏门/非铁活板门/按钮/拉杆，
 *      显式拒绝铁门/铁活板门（`redstone_only_door`）与箱子/熔炉等容器；
 *   3. 睡觉遵循主世界昼夜/雷暴、占床与阻止入睡敌怪规则，支持显式 `setSpawnOnly`/`allowDaytimeSpawn` 白天设重生点，
 *      全部耗时调用支持 `ctx.checkAlive()` 毫秒级中断与定时器清理。
 */

import { Vec3 } from 'vec3';
import { classifyMcEntity } from '../connection/bot-session.js';
import { appendIgnoreDangerHint } from '../runtime/supervisor.js';
import {
  lookAtWithTimeoutGuard,
  runWithTimeoutAndAbort,
  type TimeoutGuardResult,
} from './timeout-guard.js';
import type { Json, PrimitiveContext, PrimitiveResult } from './types.js';
import {
  distanceTo,
  equipItem,
  isDoorBlockName,
  isFenceGateBlockName,
  isRedstoneOnlyDoorName,
  isWaterSourceBlock,
  parseBlockPos,
  readBlockOpenState,
  readBlockProperties,
  readDoorHalfState,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
  type McInventoryItemView,
} from './world.js';

export { isRedstoneOnlyDoorName, readBlockOpenState, readDoorHalfState } from './world.js';

const MAX_INTERACT_DISTANCE = 4.5;
const MAX_BED_DISTANCE = 3.0;
const DROP_LOOK_HEIGHT = 1.0;

const CONTAINER_BLOCKS: ReadonlySet<string> = new Set([
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'furnace',
  'blast_furnace',
  'smoker',
  'crafting_table',
  'dispenser',
  'dropper',
  'hopper',
  'brewing_stand',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'grindstone',
  'loom',
  'cartography_table',
  'smithing_table',
  'stonecutter',
  'beacon',
  'crafter',
  'shulker_box',
]);

function normalizeName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('minecraft:')) return trimmed.slice('minecraft:'.length);
  return trimmed;
}

function jsonPos(p: BlockPos): Json {
  return { x: p.x, y: p.y, z: p.z };
}

function success(output: Json): PrimitiveResult {
  return { outcome: 'success', output };
}

function failure(reason: string, output: Json | null = null): PrimitiveResult {
  return { outcome: 'failure', reason, output };
}

function invalidated(reason: string, output: Json | null = null): PrimitiveResult {
  return { outcome: 'invalidated', reason, output };
}

function interrupted(reason: string, output: Json | null = null): PrimitiveResult {
  return { outcome: 'interrupted', reason, output };
}

function timedOut(reason: string, output: Json | null = null): PrimitiveResult {
  return { outcome: 'timeout', reason, output };
}

function outcomeUnknown(reason: string, output: Json | null = null): PrimitiveResult {
  return { outcome: 'outcomeUnknown', reason, output };
}

export function isContainerBlockName(rawName: string): boolean {
  const n = normalizeName(rawName);
  if (CONTAINER_BLOCKS.has(n)) return true;
  return n.endsWith('_shulker_box');
}

export function isBedBlockName(rawName: string): boolean {
  const n = normalizeName(rawName);
  return n === 'bed' || n.endsWith('_bed');
}

export function isSignBlockName(rawName: string): boolean {
  const n = normalizeName(rawName);
  return n === 'sign' || n === 'wall_sign' || n.endsWith('_sign') || n.endsWith('_hanging_sign');
}

const EXTRA_ACTIVATABLE_BLOCKS: ReadonlySet<string> = new Set([
  'repeater',
  'comparator',
  'daylight_detector',
  'campfire',
  'soul_campfire',
  'cake',
  'bell',
  'note_block',
  'jukebox',
  'composter',
  'lectern',
  'chiseled_bookshelf',
  'decorated_pot',
  'flower_pot',
  'respawn_anchor',
  'dragon_egg',
  'sweet_berry_bush',
  'cave_vines',
  'cave_vines_plant',
  'redstone_ore',
  'deepslate_redstone_ore',
  'tnt',
  'lodestone',
  'vault',
  'trial_spawner',
  'candle_cake',
  'cauldron',
]);

export function isActivatableBlockName(rawName: string): boolean {
  const n = normalizeName(rawName);
  if (n === '' || isRedstoneOnlyDoorName(n) || isContainerBlockName(n) || isBedBlockName(n)) {
    return false;
  }
  if (isDoorBlockName(n) || isFenceGateBlockName(n)) return true;
  if (n === 'trapdoor' || n === 'trap_door' || n.endsWith('_trapdoor')) return true;
  if (n === 'lever' || n.endsWith('_button') || n === 'button') return true;
  if (EXTRA_ACTIVATABLE_BLOCKS.has(n)) return true;
  return (
    n.endsWith('_candle_cake') ||
    n.endsWith('_candle') ||
    n.endsWith('_sign') ||
    n.endsWith('_hanging_sign') ||
    n.endsWith('_cauldron') ||
    n.startsWith('potted_')
  );
}

function parseBoolLike(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 1 || raw === '1') return true;
  if (raw === 'false' || raw === 0 || raw === '0') return false;
  return null;
}

export function readBedOccupiedState(blk: McBlockView | null | undefined): boolean | null {
  if (blk === null || blk === undefined) return null;
  if (typeof blk.occupied === 'boolean') return blk.occupied;
  const props = readBlockProperties(blk);
  const propOcc = props !== null ? parseBoolLike(Reflect.get(props, 'occupied')) : null;
  if (propOcc !== null) return propOcc;
  return parseBoolLike(Reflect.get(blk as object, 'occupied'));
}

export function normalizeDimensionName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return null;
  if (trimmed.startsWith('minecraft:')) return trimmed.slice('minecraft:'.length);
  return trimmed;
}

export function isOverworldDimension(raw: string | null | undefined): boolean {
  return normalizeDimensionName(raw) === 'overworld';
}

export function isNightOrThunderstorm(input: {
  readonly timeOfDay: number | null;
  readonly isRaining?: boolean;
  readonly thunderState?: number;
}): boolean {
  const thunder = input.isRaining === true && typeof input.thunderState === 'number' && input.thunderState > 0;
  if (thunder) return true;
  const rawTod = input.timeOfDay;
  if (typeof rawTod !== 'number' || !Number.isFinite(rawTod)) return false;
  const tod = ((Math.floor(rawTod) % 24_000) + 24_000) % 24_000;
  if (input.isRaining === true) {
    return tod >= 12010 && tod <= 23991;
  }
  return tod >= 12541 && tod <= 23458;
}

async function waitTicksGuarded(
  bot: McBotLike,
  ticks: number,
  deadlineMs: number,
  ctx: PrimitiveContext,
): Promise<{ readonly interruptedReason: string } | { readonly interruptedReason: null; readonly timedOut: boolean }> {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0 || typeof bot.waitForTicks !== 'function') {
    return { interruptedReason: null, timedOut: true };
  }
  const res = await runWithTimeoutAndAbort(
    () => bot.waitForTicks!(ticks),
    Math.max(50, Math.min(200, remaining)),
    ctx,
  );
  if (!res.ok) {
    if (res.kind === 'interrupted') {
      return { interruptedReason: res.reason };
    }
    return { interruptedReason: null, timedOut: true };
  }
  const postAlive = ctx.checkAlive();
  if (!postAlive.ok) {
    return { interruptedReason: postAlive.reason };
  }
  return { interruptedReason: null, timedOut: false };
}

function readMatchingInventory(
  bot: McBotLike,
  wantedItem: string,
): { readonly totalCount: number; readonly items: readonly McInventoryItemView[] } {
  const inv = bot.inventory;
  if (inv === null || inv === undefined || typeof inv.items !== 'function') {
    return { totalCount: 0, items: [] };
  }
  const all = inv.items();
  const matched: McInventoryItemView[] = [];
  let totalCount = 0;
  for (const it of all) {
    if (normalizeName(it.name) !== wantedItem) continue;
    const cnt = typeof it.count === 'number' && Number.isFinite(it.count) && it.count > 0 ? Math.floor(it.count) : 0;
    if (cnt <= 0) continue;
    matched.push(it);
    totalCount += cnt;
  }
  return { totalCount, items: matched };
}

function normalizeSleepError(rawMsg: string): string {
  const lower = rawMsg.toLowerCase();
  if (lower.includes('already sleeping')) return 'already_sleeping';
  if (lower.includes('occupied')) return 'bed_occupied';
  if (lower.includes('monster')) return 'monsters_nearby';
  if (lower.includes('not night') || lower.includes('thunderstorm')) return 'not_night_or_thunderstorm';
  if (lower.includes('too far') || lower.includes('cant click the bed')) return 'bed_too_far';
  if (lower.includes('not a bed') || lower.includes('half bed')) return 'not_a_bed';
  return rawMsg;
}

/**
 * `drop-item`：将背包中指定数量物品朝玩家/目标方向丢出。
 */
export function dropItem(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const rawName = typeof p['itemName'] === 'string' ? normalizeName(p['itemName']) : '';
    if (rawName === '') {
      return failure('invalid_item_name');
    }

    const rawCount = p['count'];
    let requestedCount = 1;
    if (rawCount !== undefined) {
      if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || rawCount <= 0) {
        return failure('invalid_drop_count');
      }
      requestedCount = Math.max(1, Math.min(64, Math.floor(rawCount)));
    }

    const timeoutMs =
      typeof p['timeoutMs'] === 'number' && Number.isFinite(p['timeoutMs']) && p['timeoutMs'] > 0
        ? Math.min(8000, p['timeoutMs'])
        : 4000;

    const inv = bot.inventory;
    if (inv === null || inv === undefined || typeof inv.items !== 'function') {
      return failure('inventory_unavailable');
    }

    const before = readMatchingInventory(bot, rawName);
    if (before.totalCount <= 0 || before.items.length === 0) {
      return failure('item_not_in_inventory', { itemName: rawName, available: 0 });
    }

    const actualCount = Math.min(requestedCount, before.totalCount);
    const targetPos = p['targetPosition'] !== undefined ? parseBlockPosOrFloat(p['targetPosition']) : null;

    if (targetPos !== null && typeof bot.lookAt === 'function') {
      const stillPreLook = ctx.checkAlive();
      if (!stillPreLook.ok) return interrupted(stillPreLook.reason);
      const lookRes = await runWithTimeoutAndAbort(
        () =>
          bot.lookAt!(
            toVec3(bot, { x: targetPos.x, y: targetPos.y + DROP_LOOK_HEIGHT, z: targetPos.z }),
            false,
          ),
        Math.min(800, timeoutMs),
        ctx,
      );
      if (!lookRes.ok && lookRes.kind === 'interrupted') {
        return interrupted(lookRes.reason);
      }
      const stillPostLook = ctx.checkAlive();
      if (!stillPostLook.ok) return interrupted(stillPostLook.reason);
    }

    const first = before.items[0]!;
    const itemTypeFromReg = bot.registry?.itemsByName?.[rawName]?.id;
    const itemType =
      typeof first.type === 'number' && Number.isFinite(first.type)
        ? first.type
        : typeof itemTypeFromReg === 'number' && Number.isFinite(itemTypeFromReg)
          ? itemTypeFromReg
          : null;

    let dropRun: TimeoutGuardResult<void>;

    if (typeof bot.toss === 'function' && itemType !== null) {
      dropRun = await runWithTimeoutAndAbort(
        () => bot.toss!(itemType, null, actualCount),
        timeoutMs,
        ctx,
      );
    } else if (
      typeof bot.tossStack === 'function' &&
      actualCount === (typeof first.count === 'number' ? first.count : 0)
    ) {
      dropRun = await runWithTimeoutAndAbort(() => bot.tossStack!(first), timeoutMs, ctx);
    } else {
      return failure('toss_primitive_unavailable');
    }

    if (!dropRun.ok) {
      if (dropRun.kind === 'interrupted') return interrupted(dropRun.reason);
      if (dropRun.kind === 'timeout') return timedOut('drop_timeout');
      return failure(`drop_failed:${dropRun.reason}`);
    }

    let after = readMatchingInventory(bot, rawName);
    if (after.totalCount === before.totalCount && typeof bot.waitForTicks === 'function') {
      const waitDeadline = Date.now() + 300;
      for (
        let t = 0;
        t < 3 && after.totalCount === before.totalCount && Date.now() < waitDeadline;
        t += 1
      ) {
        const w = await waitTicksGuarded(bot, 1, waitDeadline, ctx);
        if (w.interruptedReason !== null) return interrupted(w.interruptedReason);
        after = readMatchingInventory(bot, rawName);
        if (w.timedOut) break;
      }
    }

    const verifiedDelta = Math.max(0, before.totalCount - after.totalCount);
    if (verifiedDelta === 0) {
      return outcomeUnknown('drop_unconfirmed', {
        itemName: rawName,
        requestedCount,
        droppedCount: 0,
        remainingCount: after.totalCount,
        verifiedDelta: 0,
      });
    }
    return success({
      itemName: rawName,
      requestedCount,
      droppedCount: verifiedDelta,
      remainingCount: after.totalCount,
      verifiedDelta,
    });
  };
}

function parseBlockPosOrFloat(raw: Json): BlockPos | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, Json>;
  const x = o['x'];
  const y = o['y'];
  const z = o['z'];
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    typeof z !== 'number' ||
    !Number.isFinite(z)
  ) {
    return null;
  }
  return { x, y, z };
}

/**
 * `activate-block`：受控交互激活非铁门/栅栏门/非铁活板门/按钮/拉杆。
 */
export function activateBlock(
  bot: McBotLike,
  hooks?: { readonly ignoreDanger?: boolean },
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const pos = parseBlockPos(p['position'] ?? null);
    if (pos === null) return failure('invalid_position');

    const rawDesired = p['desiredState'];
    const desiredState: 'open' | 'closed' | 'toggle' =
      rawDesired === 'open' || rawDesired === 'closed' || rawDesired === 'toggle'
        ? rawDesired
        : 'toggle';

    const timeoutMs =
      typeof p['timeoutMs'] === 'number' && Number.isFinite(p['timeoutMs']) && p['timeoutMs'] > 0
        ? Math.min(5000, p['timeoutMs'])
        : 2500;

    const selfPos = bot.entity?.position;
    if (selfPos === undefined) return invalidated('self_position_unavailable');

    const center: BlockPos = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
    const eyeDist = distanceTo({ x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z }, center);
    const dist = Math.min(distanceTo(selfPos, center), eyeDist);
    if (dist > MAX_INTERACT_DISTANCE) {
      return failure('block_too_far', { position: jsonPos(pos), distance: Number(dist.toFixed(2)) });
    }

    const blk = bot.blockAt(toVec3(bot, pos));
    if (blk === null) return failure('block_not_found', { position: jsonPos(pos) });

    const blockName = normalizeName(blk.name);
    if (isRedstoneOnlyDoorName(blockName)) {
      return failure('redstone_only_door', { position: jsonPos(pos), blockName });
    }
    if (isContainerBlockName(blockName)) {
      return failure('container_interaction_not_allowed', { position: jsonPos(pos), blockName });
    }
    const allowBedSetSpawn = isBedBlockName(blockName) && p['setSpawn'] === true;
    const allowExplosiveActivation = hooks?.ignoreDanger === true;
    if (isBedBlockName(blockName) && !allowBedSetSpawn) {
      return failure('use_sleep_action_for_bed', { position: jsonPos(pos), blockName });
    }
    if (allowBedSetSpawn && !isOverworldDimension(bot.game?.dimension ?? null) && !allowExplosiveActivation) {
      return failure('bed_explodes_outside_overworld', {
        position: jsonPos(pos),
        blockName,
        detail: appendIgnoreDangerHint(`当前维度非主世界，设置床重生点会引发爆炸`),
      });
    }
    if (blockName === 'tnt' && !allowExplosiveActivation) {
      return failure('explosive_block_requires_opt_in', {
        position: jsonPos(pos),
        blockName,
        detail: appendIgnoreDangerHint(`激活 TNT 会引发爆炸`),
      });
    }
    if (blockName === 'respawn_anchor') {
      const dim = normalizeDimensionName(bot.game?.dimension ?? null);
      if (dim !== 'the_nether' && !allowExplosiveActivation) {
        return failure('respawn_anchor_explodes_outside_nether', {
          position: jsonPos(pos),
          blockName,
          dimension: dim,
          detail: appendIgnoreDangerHint(`当前维度 ${dim || 'unknown'} 非下界，激活重生锚会引发爆炸`),
        });
      }
    }
    if (!allowBedSetSpawn && !isActivatableBlockName(blockName)) {
      return failure('block_not_activatable', { position: jsonPos(pos), blockName });
    }

    const beforeOpen = readBlockOpenState(blk);
    if (
      (desiredState === 'open' && beforeOpen === true) ||
      (desiredState === 'closed' && beforeOpen === false)
    ) {
      return success({
        position: jsonPos(pos),
        blockName,
        open: beforeOpen,
        beforeOpen,
        afterOpen: beforeOpen,
        changed: false,
        alreadyInDesiredState: true,
      });
    }

    if (typeof bot.activateBlock !== 'function') {
      return failure('activate_block_unavailable');
    }

    if (typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(bot, toVec3(bot, center), ctx, 1_000);
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    const res = await runWithTimeoutAndAbort(() => bot.activateBlock!(blk), timeoutMs, ctx);
    if (!res.ok) {
      if (res.kind === 'interrupted') return interrupted(res.reason);
      if (res.kind === 'timeout') return timedOut('activate_block_timeout');
      return failure(`activate_block_failed:${res.reason}`);
    }

    let afterBlk = bot.blockAt(toVec3(bot, pos));
    let afterOpen = readBlockOpenState(afterBlk);
    if (
      beforeOpen !== null &&
      afterOpen === beforeOpen &&
      typeof bot.waitForTicks === 'function'
    ) {
      const waitDeadline = Date.now() + Math.min(800, Math.max(100, ctx.remainingMs));
      for (
        let tick = 0;
        tick < 16 && afterOpen === beforeOpen && Date.now() < waitDeadline;
        tick += 1
      ) {
        const w = await waitTicksGuarded(bot, 1, waitDeadline, ctx);
        if (w.interruptedReason !== null) return interrupted(w.interruptedReason);
        afterBlk = bot.blockAt(toVec3(bot, pos));
        afterOpen = readBlockOpenState(afterBlk);
        if (w.timedOut) break;
      }
    }

    if (desiredState === 'open' && beforeOpen !== null && afterOpen !== true) {
      return failure('activate_state_unchanged', { position: jsonPos(pos), blockName, open: afterOpen });
    }
    if (desiredState === 'closed' && beforeOpen !== null && afterOpen !== false) {
      return failure('activate_state_unchanged', { position: jsonPos(pos), blockName, open: afterOpen });
    }
    if (desiredState === 'toggle' && beforeOpen !== null && afterOpen === beforeOpen) {
      return outcomeUnknown('activate_state_unchanged', {
        position: jsonPos(pos),
        blockName,
        open: afterOpen,
        beforeOpen,
        afterOpen,
        changed: false,
      });
    }

    return success({
      position: jsonPos(pos),
      blockName,
      open: afterOpen ?? (beforeOpen === null ? null : !beforeOpen),
      beforeOpen,
      afterOpen,
      changed: true,
      alreadyInDesiredState: false,
    });
  };
}

/**
 * `sleep-in-bed`：主世界夜晚/雷暴受控入睡（含防炸床维度锁与占床/近怪前置检查）。
 */
export function sleepInBed(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const rawDimension = bot.game?.dimension ?? null;
    const isOverworld = isOverworldDimension(rawDimension);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const pos = parseBlockPos(p['position'] ?? null);
    const setSpawnOnly = p['setSpawnOnly'] === true;
    const allowDaytimeSpawn = p['allowDaytimeSpawn'] === true || p['force'] === true;

    if (bot.isSleeping === true && !setSpawnOnly) {
      return success({
        alreadySleeping: true,
        isSleeping: true,
        ...(pos !== null ? { position: jsonPos(pos) } : {}),
      });
    }

    if (pos === null) return failure('invalid_position');

    const selfPos = bot.entity?.position;
    if (selfPos === undefined) return invalidated('self_position_unavailable');

    const center: BlockPos = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
    const dist = distanceTo(selfPos, center);
    if (dist > MAX_BED_DISTANCE) {
      return failure('bed_too_far', { position: jsonPos(pos), distance: Number(dist.toFixed(2)) });
    }

    const blk = bot.blockAt(toVec3(bot, pos));
    if (blk === null) return failure('bed_not_found', { position: jsonPos(pos) });

    const blockName = normalizeName(blk.name);
    const isBed = isBedBlockName(blockName) || (typeof bot.isABed === 'function' && bot.isABed(blk));
    if (!isBed) {
      return failure('not_a_bed', { position: jsonPos(pos), blockName });
    }

    if (readBedOccupiedState(blk) === true) {
      return failure('bed_occupied', { position: jsonPos(pos), blockName });
    }

    const timeoutMs =
      typeof p['timeoutMs'] === 'number' && Number.isFinite(p['timeoutMs']) && p['timeoutMs'] > 0
        ? Math.min(6000, p['timeoutMs'])
        : 3500;

    if (setSpawnOnly) {
      if (typeof bot.activateBlock === 'function') {
        const actRes = await runWithTimeoutAndAbort(() => bot.activateBlock!(blk), timeoutMs, ctx);
        if (!actRes.ok) {
          if (actRes.kind === 'interrupted') return interrupted(actRes.reason);
          if (actRes.kind === 'timeout') return timedOut('sleep_timeout');
          return failure(normalizeSleepError(actRes.reason), { position: jsonPos(pos), blockName });
        }
        return success({
          spawnPointSet: true,
          isSleeping: bot.isSleeping === true,
          position: jsonPos(pos),
          blockName,
        });
      }
      if (typeof bot.sleep !== 'function') {
        return failure('sleep_primitive_unavailable');
      }
      const spRes = await runWithTimeoutAndAbort(() => bot.sleep!(blk), timeoutMs, ctx);
      if (!spRes.ok) {
        if (spRes.kind === 'interrupted') return interrupted(spRes.reason);
        if (spRes.kind === 'timeout') return timedOut('sleep_timeout');
        const norm = normalizeSleepError(spRes.reason);
        if (norm === 'not_night_or_thunderstorm') {
          return success({
            spawnPointSet: true,
            isSleeping: bot.isSleeping === true,
            position: jsonPos(pos),
            blockName,
          });
        }
        return failure(norm, { position: jsonPos(pos), blockName });
      }
      return success({
        spawnPointSet: true,
        isSleeping: bot.isSleeping ?? true,
        position: jsonPos(pos),
        blockName,
      });
    }

    if (isOverworld && !allowDaytimeSpawn) {
      const timeOfDay =
        typeof bot.time?.timeOfDay === 'number' && Number.isFinite(bot.time.timeOfDay)
          ? bot.time.timeOfDay
          : null;
      if (
        !isNightOrThunderstorm({
          timeOfDay,
          isRaining: bot.isRaining === true,
          thunderState: typeof bot.thunderState === 'number' ? bot.thunderState : 0,
        })
      ) {
        return failure('not_night_or_thunderstorm', { timeOfDay });
      }

      if (hasNearbyHostileMonster(bot, pos)) {
        return failure('monsters_nearby', { position: jsonPos(pos) });
      }
    }

    if (typeof bot.sleep !== 'function') {
      return failure('sleep_primitive_unavailable');
    }

    const res = await runWithTimeoutAndAbort(() => bot.sleep!(blk), timeoutMs, ctx);
    if (!res.ok) {
      if (res.kind === 'interrupted') return interrupted(res.reason);
      if (res.kind === 'timeout') return timedOut('sleep_timeout');
      const norm = normalizeSleepError(res.reason);
      if (norm === 'already_sleeping') {
        return success({ alreadySleeping: true, isSleeping: true, position: jsonPos(pos), blockName });
      }
      return failure(norm, { position: jsonPos(pos), blockName });
    }

    return success({
      alreadySleeping: false,
      isSleeping: bot.isSleeping ?? true,
      position: jsonPos(pos),
      blockName,
    });
  };
}

/**
 * `wake-from-bed`：安全离床唤醒。
 */
export function wakeFromBed(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    if (bot.isSleeping === false) {
      return success({ alreadyAwake: true, isSleeping: false });
    }

    if (typeof bot.wake !== 'function') {
      if (bot.isSleeping === undefined) {
        return success({ alreadyAwake: true, isSleeping: false });
      }
      return failure('wake_primitive_unavailable');
    }

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const timeoutMs =
      typeof p['timeoutMs'] === 'number' && Number.isFinite(p['timeoutMs']) && p['timeoutMs'] > 0
        ? Math.min(4000, p['timeoutMs'])
        : 2000;

    const res = await runWithTimeoutAndAbort(() => bot.wake!(), timeoutMs, ctx);
    if (!res.ok) {
      if (res.kind === 'interrupted') return interrupted(res.reason);
      if (res.kind === 'timeout') return timedOut('wake_timeout');
      if (res.reason.toLowerCase().includes('already awake')) {
        return success({ alreadyAwake: true, isSleeping: false });
      }
      return failure(`wake_failed:${res.reason}`);
    }

    if (bot.isSleeping === true && typeof bot.waitForTicks === 'function') {
      const wakeDeadline = Date.now() + Math.min(600, timeoutMs);
      for (
        let t = 0;
        t < 12 && bot.isSleeping === true && Date.now() < wakeDeadline;
        t += 1
      ) {
        const w = await waitTicksGuarded(bot, 1, wakeDeadline, ctx);
        if (w.interruptedReason !== null) return interrupted(w.interruptedReason);
        if (w.timedOut) break;
      }
    }
    if (bot.isSleeping === true) {
      return outcomeUnknown('wake_unconfirmed', { alreadyAwake: false, isSleeping: true });
    }
    return success({ alreadyAwake: false, isSleeping: false });
  };
}

const NON_SLEEP_BLOCKING_HOSTILES: ReadonlySet<string> = new Set([
  'slime',
  'magma_cube',
  'shulker',
  'phantom',
  'ghast',
  'ender_dragon',
  'warden',
  'hoglin',
]);

function hasNearbyHostileMonster(bot: McBotLike, bedPos: BlockPos): boolean {
  const entities = bot.entities;
  if (entities === undefined || entities === null) return false;
  const selfEntityId = (bot.entity as { id?: number } | null | undefined)?.id;
  for (const raw of Object.values(entities)) {
    if (raw === null || raw === undefined || typeof raw !== 'object') continue;
    const ent = raw as {
      id?: unknown;
      name?: unknown;
      type?: unknown;
      kind?: unknown;
      position?: { x?: unknown; y?: unknown; z?: unknown } | null;
    };
    if (typeof selfEntityId === 'number' && ent.id === selfEntityId) continue;
    const p = ent.position;
    if (
      p === undefined ||
      p === null ||
      typeof p.x !== 'number' ||
      typeof p.y !== 'number' ||
      typeof p.z !== 'number'
    ) {
      continue;
    }
    const entName = normalizeName(typeof ent.name === 'string' ? ent.name : null);
    if (NON_SLEEP_BLOCKING_HOSTILES.has(entName)) continue;
    const cls = classifyMcEntity({
      name: typeof ent.name === 'string' ? ent.name : null,
      type: typeof ent.type === 'string' ? ent.type : null,
    });
    if (cls !== 'hostileMob') continue;
    if (
      Math.abs(p.x - bedPos.x) <= 8 &&
      Math.abs(p.z - bedPos.z) <= 8 &&
      p.y >= bedPos.y - 5 &&
      p.y <= bedPos.y + 4
    ) {
      return true;
    }
  }
  return false;
}

interface CropRuleSpec {
  readonly kind: 'crop' | 'berry_bush' | 'vine_berry';
  readonly matureAge: number;
  readonly requiresFarmland: boolean;
  readonly requiredBaseBlock?: string;
  readonly replantItem: string | null;
}

const CROP_RULES: Readonly<Record<string, CropRuleSpec>> = {
  wheat: { kind: 'crop', matureAge: 7, requiresFarmland: true, replantItem: 'wheat_seeds' },
  carrots: { kind: 'crop', matureAge: 7, requiresFarmland: true, replantItem: 'carrot' },
  potatoes: { kind: 'crop', matureAge: 7, requiresFarmland: true, replantItem: 'potato' },
  beetroots: { kind: 'crop', matureAge: 3, requiresFarmland: true, replantItem: 'beetroot_seeds' },
  sweet_berry_bush: { kind: 'berry_bush', matureAge: 2, requiresFarmland: false, replantItem: null },
  nether_wart: {
    kind: 'crop',
    matureAge: 3,
    requiresFarmland: false,
    requiredBaseBlock: 'soul_sand',
    replantItem: 'nether_wart',
  },
  cocoa: { kind: 'crop', matureAge: 2, requiresFarmland: false, replantItem: null },
  torchflower_crop: { kind: 'crop', matureAge: 2, requiresFarmland: true, replantItem: 'torchflower_seeds' },
  pitcher_crop: { kind: 'crop', matureAge: 4, requiresFarmland: true, replantItem: 'pitcher_pod' },
  cave_vines: { kind: 'vine_berry', matureAge: 0, requiresFarmland: false, replantItem: null },
  cave_vines_plant: { kind: 'vine_berry', matureAge: 0, requiresFarmland: false, replantItem: null },
  sugar_cane: { kind: 'crop', matureAge: 0, requiresFarmland: false, replantItem: null },
  pumpkin: { kind: 'crop', matureAge: 0, requiresFarmland: false, replantItem: null },
  melon: { kind: 'crop', matureAge: 0, requiresFarmland: false, replantItem: null },
};

export interface ScannedCropEntry {
  readonly name: string;
  readonly kind: 'crop' | 'berry_bush' | 'vine_berry';
  readonly position: BlockPos;
  readonly age: number;
  readonly matureAge: number;
  readonly mature: boolean;
  readonly onFarmland: boolean;
  readonly replantItem: string | null;
  readonly distance: number;
  readonly standPosition: BlockPos | null;
}

function isVineBerriesReady(blk: McBlockView): boolean {
  const props = readBlockProperties(blk);
  if (props === null) return false;
  return parseBoolLike(Reflect.get(props, 'berries')) === true;
}

function readBlockAge(blk: McBlockView): number {
  const props = readBlockProperties(blk);
  if (props !== null && props['age'] !== undefined) {
    const parsed = Number(props['age']);
    if (Number.isFinite(parsed)) return Math.floor(parsed);
  }
  if (typeof blk.metadata === 'number' && Number.isFinite(blk.metadata)) {
    return Math.floor(blk.metadata);
  }
  return 0;
}

function isAirBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeName(rawName);
  return n === 'air' || n === 'cave_air' || n === 'void_air';
}

function findSafeAdjacentStandSpot(
  bot: McBotLike,
  targetPos: BlockPos,
): BlockPos | null {
  const selfPos = bot.entity?.position ?? null;
  const candidates: BlockPos[] = [];
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    for (const dy of [0, -1, 1]) {
      const cx = targetPos.x + dx;
      const cy = targetPos.y + dy;
      const cz = targetPos.z + dz;
      const floor = bot.blockAt(toVec3(bot, { x: cx, y: cy - 1, z: cz }));
      const feet = bot.blockAt(toVec3(bot, { x: cx, y: cy, z: cz }));
      const head = bot.blockAt(toVec3(bot, { x: cx, y: cy + 1, z: cz }));
      if (!floor || !feet || !head) continue;
      if (floor.boundingBox !== 'block') continue;
      if (feet.boundingBox !== 'empty' || head.boundingBox !== 'empty') continue;
      const fn = normalizeName(feet.name);
      const fln = normalizeName(floor.name);
      if (
        fn === 'sweet_berry_bush' ||
        fn === 'lava' ||
        fn === 'fire' ||
        fln === 'lava' ||
        fln === 'farmland'
      ) {
        continue;
      }
      const spot: BlockPos = { x: cx + 0.5, y: cy, z: cz + 0.5 };
      const reach = Math.hypot(
        targetPos.x + 0.5 - spot.x,
        targetPos.y + 0.5 - (spot.y + 1.0),
        targetPos.z + 0.5 - spot.z,
      );
      if (reach > MAX_INTERACT_DISTANCE - 0.5) continue;
      candidates.push(spot);
    }
  }
  if (candidates.length === 0) return null;
  if (selfPos === null) return candidates[0]!;
  candidates.sort((a, b) => distanceTo(selfPos, a) - distanceTo(selfPos, b));
  return candidates[0]!;
}

/**
 * 只读扫描周围已有耕地上的农作物及安全可采甜浆果丛。
 * 硬护栏：不破坏既有耕地，也不返回会踩进浆果丛的落脚点。
 */
export function scanNearbyCrops(
  bot: McBotLike | null | undefined,
  options?: {
    readonly maxDistance?: number;
    readonly includeImmature?: boolean;
    readonly excludeKeys?: ReadonlySet<string>;
    readonly isWithinRadius?: (pos: BlockPos) => boolean;
  },
): readonly ScannedCropEntry[] {
  if (!bot || !bot.entity?.position) return [];
  const self = bot.entity.position;
  const maxDist =
    typeof options?.maxDistance === 'number' && Number.isFinite(options.maxDistance)
      ? Math.max(1, Math.min(20, Math.floor(options.maxDistance)))
      : 10;
  const includeImmature = options?.includeImmature === true;
  const cx = Math.floor(self.x);
  const cy = Math.floor(self.y);
  const cz = Math.floor(self.z);

  const out: ScannedCropEntry[] = [];
  for (let dx = -maxDist; dx <= maxDist; dx += 1) {
    for (let dz = -maxDist; dz <= maxDist; dz += 1) {
      if (dx * dx + dz * dz > maxDist * maxDist) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        const px = cx + dx;
        const py = cy + dy;
        const pz = cz + dz;
        const key = `${px},${py},${pz}`;
        if (options?.excludeKeys?.has(key)) continue;

        const blk = bot.blockAt(toVec3(bot, { x: px, y: py, z: pz }));
        if (!blk) continue;
        const name = normalizeName(blk.name);
        const rule = CROP_RULES[name];
        if (!rule) continue;

        const pos: BlockPos = { x: px, y: py, z: pz };
        if (options?.isWithinRadius && !options.isWithinRadius(pos)) continue;

        const below = bot.blockAt(toVec3(bot, { x: px, y: py - 1, z: pz }));
        const belowName = below !== null ? normalizeName(below.name) : '';
        const onFarmland = belowName === 'farmland';
        if (rule.requiresFarmland && !onFarmland) continue;
        if (rule.requiredBaseBlock !== undefined && belowName !== rule.requiredBaseBlock) continue;
        if (name === 'sugar_cane' && belowName !== 'sugar_cane') continue;

        const age = readBlockAge(blk);
        const mature =
          rule.kind === 'vine_berry' ? isVineBerriesReady(blk) : age >= rule.matureAge;
        if (!mature && !includeImmature) continue;

        const standPosition =
          rule.kind === 'berry_bush'
            ? findSafeAdjacentStandSpot(bot, pos)
            : (findSafeAdjacentStandSpot(bot, pos) ?? { x: px + 0.5, y: py, z: pz + 0.5 });
        if (rule.kind === 'berry_bush' && standPosition === null) continue;

        const dist = Math.hypot(px + 0.5 - self.x, py - self.y, pz + 0.5 - self.z);
        out.push({
          name,
          kind: rule.kind,
          position: pos,
          age,
          matureAge: rule.matureAge,
          mature,
          onFarmland,
          replantItem: rule.replantItem,
          distance: Number(dist.toFixed(2)),
          standPosition,
        });
      }
    }
  }

  out.sort((a, b) => a.distance - b.distance);
  return out;
}

export interface HarvestCropHooks {
  readonly checkWithinRadius?: (pos: BlockPos) => { readonly ok: boolean; readonly detail?: string };
}

/**
 * 收割已成熟农作物并自动补种（甜浆果丛仅右键摘果不破坏丛体且严禁踩入）。
 * 硬护栏：仅处理成熟作物/浆果，绝不挖掘或破坏下方 `farmland`。
 */
export function harvestMatureCrop(
  bot: McBotLike,
  hooks?: HarvestCropHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const pos = parseBlockPos((p['position'] ?? p) as Json);
    if (pos === null) return failure('invalid_position');

    if (hooks?.checkWithinRadius !== undefined) {
      const guard = hooks.checkWithinRadius(pos);
      if (!guard.ok) {
        return failure('out_of_autonomy_radius', {
          position: jsonPos(pos),
          ...(guard.detail !== undefined ? { detail: guard.detail } : {}),
        });
      }
    }

    const selfPos = bot.entity?.position;
    if (selfPos !== undefined) {
      const dist = Math.hypot(pos.x + 0.5 - selfPos.x, pos.y + 0.5 - (selfPos.y + 1.0), pos.z + 0.5 - selfPos.z);
      if (dist > MAX_INTERACT_DISTANCE) {
        return failure('target_out_of_reach', { position: jsonPos(pos), distance: Number(dist.toFixed(2)) });
      }
    }

    const rawBlock = bot.blockAt(toVec3(bot, pos));
    if (rawBlock === null) return failure('block_unloaded', { position: jsonPos(pos) });
    const cropName = normalizeName(rawBlock.name);
    const rule = CROP_RULES[cropName];
    if (!rule) {
      return failure('unsupported_crop_block', { position: jsonPos(pos), blockName: cropName });
    }

    const age = readBlockAge(rawBlock);
    const isMature =
      rule.kind === 'vine_berry' ? isVineBerriesReady(rawBlock) : age >= rule.matureAge;
    if (!isMature) {
      return failure('crop_not_mature', {
        position: jsonPos(pos),
        blockName: cropName,
        age,
        requiredAge: rule.matureAge,
      });
    }

    if (rule.kind === 'berry_bush' || rule.kind === 'vine_berry') {
      if (
        rule.kind === 'berry_bush' &&
        selfPos !== undefined &&
        Math.floor(selfPos.x) === pos.x &&
        Math.floor(selfPos.y) === pos.y &&
        Math.floor(selfPos.z) === pos.z
      ) {
        return failure('must_not_step_in_berry_bush', { position: jsonPos(pos) });
      }
      if (typeof bot.activateBlock !== 'function') {
        return failure('activate_block_unavailable');
      }
      if (typeof bot.lookAt === 'function') {
        const lookRes = await lookAtWithTimeoutGuard(
          bot,
          { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 },
          ctx,
          1_000,
        );
        if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
      }
      const actRes = await runWithTimeoutAndAbort(() => bot.activateBlock!(rawBlock), 2500, ctx);
      if (!actRes.ok) {
        if (actRes.kind === 'interrupted') return interrupted(actRes.reason);
        if (actRes.kind === 'timeout') return timedOut('berry_harvest_timeout');
        return failure(actRes.reason);
      }
      const postActAlive = ctx.checkAlive();
      if (!postActAlive.ok) return interrupted(postActAlive.reason ?? 'interrupted');
      const berryAfter = bot.blockAt(toVec3(bot, pos));
      if (berryAfter === null) {
        return outcomeUnknown('采摘浆果后区块卸载，无法确认是否已摘取', { position: jsonPos(pos) });
      }
      const berryAfterName = normalizeName(berryAfter.name);
      const berryAfterAge = readBlockAge(berryAfter);
      if (rule.kind === 'vine_berry') {
        if (berryAfterName !== cropName || isVineBerriesReady(berryAfter)) {
          return outcomeUnknown('activateBlock 返回但发光浆果仍未摘除（可能服务器未处理）', {
            position: jsonPos(pos),
            afterBlock: berryAfterName,
          });
        }
        return success({
          harvested: cropName,
          kind: 'vine_berry',
          replanted: true,
          position: jsonPos(pos),
        });
      }
      if (berryAfterName !== cropName || berryAfterAge >= age) {
        return outcomeUnknown('activateBlock 返回但浆果丛成熟度未下降（可能服务器未处理）', {
          position: jsonPos(pos),
          beforeAge: age,
          afterAge: berryAfterAge,
          afterBlock: berryAfterName,
        });
      }
      return success({
        harvested: cropName,
        kind: 'berry_bush',
        replanted: true,
        position: jsonPos(pos),
      });
    }

    const expectedBase = rule.requiresFarmland ? 'farmland' : rule.requiredBaseBlock ?? null;
    const farmlandPos: BlockPos = { x: pos.x, y: pos.y - 1, z: pos.z };
    if (expectedBase !== null) {
      const baseBlock = bot.blockAt(toVec3(bot, farmlandPos));
      if (baseBlock === null || normalizeName(baseBlock.name) !== expectedBase) {
        return failure('crop_not_on_farmland', { position: jsonPos(pos), blockName: cropName, expectedBase });
      }
    }

    if (typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(
        bot,
        { x: pos.x + 0.5, y: pos.y + 0.25, z: pos.z + 0.5 },
        ctx,
        1_000,
      );
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    const digRes = await runWithTimeoutAndAbort(() => bot.dig(rawBlock, true), 4000, ctx, () => {
      if (typeof bot.stopDigging === 'function') {
        try {
          bot.stopDigging();
        } catch {
          // ignore
        }
      }
    });
    if (!digRes.ok) {
      if (digRes.kind === 'interrupted') return interrupted(digRes.reason);
      if (digRes.kind === 'timeout') return timedOut('crop_dig_timeout');
      return failure(digRes.reason);
    }

    const postDigAlive = ctx.checkAlive();
    if (!postDigAlive.ok) return interrupted(postDigAlive.reason ?? 'interrupted');

    const cropSlotAfter = bot.blockAt(toVec3(bot, pos));
    if (cropSlotAfter === null) {
      return outcomeUnknown('收割作物后区块卸载，无法确认是否已收割', { position: jsonPos(pos) });
    }
    const afterDigName = normalizeName(cropSlotAfter.name);
    if (!isAirBlockName(afterDigName)) {
      return outcomeUnknown(`dig 返回但作物位仍是 ${afterDigName}（可能服务器尚未处理）`, {
        position: jsonPos(pos),
        before: cropName,
        after: afterDigName,
      });
    }

    const wantReplant = p['replant'] !== false && rule.replantItem !== null;
    let replanted = false;
    let replantReason: string | null = null;
    if (wantReplant && rule.replantItem !== null && expectedBase !== null) {
      const seedItem = bot.itemByName(rule.replantItem);
      const farmlandAfter = bot.blockAt(toVec3(bot, farmlandPos));
      if (
        seedItem !== null &&
        farmlandAfter !== null &&
        normalizeName(farmlandAfter.name) === expectedBase
      ) {
        const eqRes = await equipItem(bot)({ itemName: rule.replantItem, destination: 'hand' }, ctx);
        if (eqRes.outcome === 'interrupted') return eqRes;
        if (eqRes.outcome === 'success') {
          const postEquipAlive = ctx.checkAlive();
          if (!postEquipAlive.ok) return interrupted(postEquipAlive.reason ?? 'interrupted');
          const placeRes = await runWithTimeoutAndAbort(
            () => bot.placeBlock(farmlandAfter, new Vec3(0, 1, 0)),
            2500,
            ctx,
          );
          if (placeRes.ok) {
            const replantAfter = bot.blockAt(toVec3(bot, pos));
            if (replantAfter === null) {
              return outcomeUnknown('补种后区块卸载，无法确认是否补种成功', {
                harvested: cropName,
                kind: 'crop',
                position: jsonPos(pos),
              });
            }
            const replantAfterName = normalizeName(replantAfter.name);
            const expectedSeedName = normalizeName(rule.replantItem);
            if (
              isAirBlockName(replantAfterName) ||
              (replantAfterName !== cropName && replantAfterName !== expectedSeedName)
            ) {
              return outcomeUnknown(
                `placeBlock 返回但补种格仍是 ${replantAfterName || 'empty'}（可能服务器尚未处理）`,
                {
                  harvested: cropName,
                  kind: 'crop',
                  position: jsonPos(pos),
                  after: replantAfterName,
                },
              );
            }
            replanted = true;
          } else if (placeRes.kind === 'interrupted') {
            return interrupted(placeRes.reason);
          } else {
            replantReason = placeRes.reason;
          }
        } else {
          replantReason = 'equip_seed_failed';
        }
      } else {
        replantReason = seedItem === null ? 'missing_seeds' : 'farmland_unavailable';
      }
    }

    return success({
      harvested: cropName,
      kind: 'crop',
      position: jsonPos(pos),
      replanted,
      ...(rule.replantItem !== null ? { replantItem: rule.replantItem } : {}),
      ...(replantReason !== null ? { replantNote: replantReason } : {}),
    });
  };
}

export function parseFaceVector(rawFace: unknown, rawFaceVec: unknown): BlockPos | null {
  if (rawFaceVec !== undefined && rawFaceVec !== null) {
    const parsed = parseBlockPos(rawFaceVec as Json);
    if (parsed !== null && Math.abs(parsed.x) + Math.abs(parsed.y) + Math.abs(parsed.z) === 1) {
      return parsed;
    }
  }
  if (typeof rawFace === 'string') {
    const f = rawFace.trim().toLowerCase();
    if (f === 'top' || f === 'up') return { x: 0, y: 1, z: 0 };
    if (f === 'bottom' || f === 'down') return { x: 0, y: -1, z: 0 };
    if (f === 'north') return { x: 0, y: 0, z: -1 };
    if (f === 'south') return { x: 0, y: 0, z: 1 };
    if (f === 'west') return { x: -1, y: 0, z: 0 };
    if (f === 'east') return { x: 1, y: 0, z: 0 };
  }
  return null;
}

/**
 * 持指定物品右键作用于目标方块（锄地、播种、树苗、骨粉、水桶倒/收水等），
 * 硬拦截纵火/爆炸物品并严格校验手长、区块加载与存活中断信号。
 */
export function useItemOnBlock(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const pos = parseBlockPos((p['position'] ?? p['blockPos'] ?? p) as Json);
    if (pos === null) return failure('invalid_position');

    const rawItem = typeof p['itemName'] === 'string' && p['itemName'].trim() !== ''
      ? normalizeName(p['itemName'])
      : null;

    const faceVec = parseFaceVector(p['face'], p['faceVector']) ?? { x: 0, y: 1, z: 0 };

    const selfPos = bot.entity?.position;
    if (selfPos !== undefined) {
      const center: BlockPos = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
      const eyeDist = distanceTo({ x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z }, center);
      const dist = Math.min(distanceTo(selfPos, center), eyeDist);
      if (dist > 5.2) {
        return failure('block_too_far', {
          position: jsonPos(pos),
          distance: Number(dist.toFixed(2)),
        });
      }
    }

    const rawTarget = bot.blockAt(toVec3(bot, pos));
    if (rawTarget === null) return failure('block_not_loaded', { position: jsonPos(pos) });
    const beforeBlock = normalizeName(rawTarget.name);
    if (isAirBlockName(beforeBlock)) {
      return failure('target_block_is_air', { position: jsonPos(pos) });
    }

    if (rawItem !== null) {
      const eqRes = await equipItem(bot)({ itemName: rawItem, destination: 'hand' }, ctx);
      if (eqRes.outcome !== 'success') {
        return eqRes;
      }
      const postEqAlive = ctx.checkAlive();
      if (!postEqAlive.ok) return interrupted(postEqAlive.reason ?? 'interrupted');
    }

    const heldName = normalizeName(bot.heldItem?.name);
    const usedItem = rawItem ?? (heldName !== '' ? heldName : 'hand');
    const isLiquidTarget =
      beforeBlock === 'water' ||
      beforeBlock === 'flowing_water' ||
      beforeBlock === 'lava' ||
      beforeBlock === 'flowing_lava';

    if (
      usedItem === 'bucket' &&
      (beforeBlock === 'water' || beforeBlock === 'flowing_water') &&
      !isWaterSourceBlock(rawTarget)
    ) {
      return failure('not_water_source', {
        position: jsonPos(pos),
        beforeBlock,
      });
    }

    if (typeof bot.lookAt === 'function') {
      const aim: BlockPos =
        usedItem === 'bucket' && isLiquidTarget
          ? {
              x: pos.x + 0.5,
              y: pos.y + 0.5,
              z: pos.z + 0.5,
            }
          : {
              x: pos.x + 0.5 + faceVec.x * 0.5,
              y: pos.y + 0.5 + faceVec.y * 0.5,
              z: pos.z + 0.5 + faceVec.z * 0.5,
            };
      // 放置方向性方块（木门/楼梯/熔炉等）前必须等待旋转包真正发给服务端（force=false）
      const lookRes = await lookAtWithTimeoutGuard(bot, new Vec3(aim.x, aim.y, aim.z), ctx, 1_000, { force: false });
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 4_000) : 4_000;
    const heldCountBefore =
      typeof bot.heldItem?.count === 'number' && Number.isFinite(bot.heldItem.count)
        ? bot.heldItem.count
        : 1;
    const isBucket =
      usedItem === 'bucket' ||
      (usedItem.endsWith('_bucket') && usedItem !== 'milk_bucket');
    const isInPlaceTool =
      usedItem.endsWith('_hoe') ||
      usedItem === 'bone_meal' ||
      usedItem.endsWith('_shovel') ||
      usedItem.endsWith('_axe') ||
      usedItem === 'shears' ||
      usedItem === 'flint_and_steel' ||
      usedItem === 'fire_charge' ||
      usedItem === 'honeycomb' ||
      usedItem === 'brush' ||
      usedItem === 'glass_bottle' ||
      usedItem === 'ender_eye' ||
      usedItem === 'potion' ||
      usedItem === 'water_bottle' ||
      usedItem === 'glow_ink_sac' ||
      usedItem === 'ink_sac' ||
      usedItem.endsWith('_dye') ||
      usedItem === 'name_tag' ||
      usedItem === 'lead' ||
      usedItem === 'firework_rocket' ||
      usedItem === 'writable_book' ||
      usedItem === 'written_book' ||
      usedItem === 'music_disc' ||
      usedItem.startsWith('music_disc_');

    if (isBucket && typeof bot.activateItem === 'function') {
      const actItemRes = await runWithTimeoutAndAbort(
        async () => {
          bot.activateItem!(false);
        },
        Math.min(1_500, budgetMs),
        ctx,
      );
      if (!actItemRes.ok) {
        return actItemRes.kind === 'interrupted'
          ? interrupted(actItemRes.reason)
          : failure(actItemRes.reason);
      }
      if (typeof bot.waitForTicks === 'function') {
        try {
          await bot.waitForTicks(2);
        } catch {
          /* ignore */
        }
      }
    } else if (isInPlaceTool && typeof bot.activateBlock === 'function') {
      const actBlkRes = await runWithTimeoutAndAbort(
        () => bot.activateBlock!(rawTarget, new Vec3(faceVec.x, faceVec.y, faceVec.z)),
        budgetMs,
        ctx,
      );
      if (!actBlkRes.ok) {
        return actBlkRes.kind === 'interrupted'
          ? interrupted(actBlkRes.reason)
          : actBlkRes.kind === 'timeout'
            ? timedOut('use_item_timeout')
            : failure(actBlkRes.reason);
      }
    } else {
      const placeRes = await runWithTimeoutAndAbort(
        () => bot.placeBlock(rawTarget, new Vec3(faceVec.x, faceVec.y, faceVec.z)),
        budgetMs,
        ctx,
      );
      if (!placeRes.ok) {
        return placeRes.kind === 'interrupted'
          ? interrupted(placeRes.reason)
          : placeRes.kind === 'timeout'
            ? timedOut('use_item_timeout')
            : failure(placeRes.reason);
      }
    }

    const postUseAlive = ctx.checkAlive();
    if (!postUseAlive.ok) return interrupted(postUseAlive.reason ?? 'interrupted');

    const destPos: BlockPos = {
      x: pos.x + faceVec.x,
      y: pos.y + faceVec.y,
      z: pos.z + faceVec.z,
    };
    const afterRaw = bot.blockAt(toVec3(bot, pos));
    const aboveRaw = bot.blockAt(toVec3(bot, destPos));
    const afterBlock = afterRaw !== null ? normalizeName(afterRaw.name) : null;
    const aboveAfterBlock = aboveRaw !== null ? normalizeName(aboveRaw.name) : null;
    const heldAfter = bot.heldItem !== undefined && bot.heldItem !== null ? normalizeName(bot.heldItem.name) : null;
    const heldCountAfter =
      typeof bot.heldItem?.count === 'number' && Number.isFinite(bot.heldItem.count)
        ? bot.heldItem.count
        : 1;

    if (
      usedItem === 'bucket' &&
      heldAfter === 'bucket' &&
      heldCountAfter >= heldCountBefore &&
      afterBlock === beforeBlock
    ) {
      return failure('bucket_fill_failed', {
        position: jsonPos(pos),
        beforeBlock,
        heldAfter,
      });
    }

    return success({
      usedItem,
      position: jsonPos(pos),
      faceVector: jsonPos(faceVec),
      beforeBlock,
      afterBlock,
      aboveAfterBlock,
    });
  };
}

const MAX_SIGN_LINES = 4;
const MAX_SIGN_LINE_LENGTH = 45;

function parseSignWriteText(raw: Json | undefined):
  | { readonly ok: true; readonly text: string; readonly lines: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly detail: string; readonly extra?: Json } {
  let textStr: string;
  if (typeof raw === 'string') {
    textStr = raw;
  } else if (Array.isArray(raw)) {
    if (!raw.every((line) => typeof line === 'string')) {
      return {
        ok: false,
        reason: 'invalid_sign_text',
        detail: '告示牌文字数组元素必须全部为字符串',
      };
    }
    textStr = raw.join('\n');
  } else {
    return {
      ok: false,
      reason: 'invalid_sign_text',
      detail: '告示牌文字必须为字符串或字符串数组',
    };
  }

  const normalized = textStr.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
  const lines = normalized.split('\n');
  if (lines.length > MAX_SIGN_LINES) {
    return {
      ok: false,
      reason: 'sign_too_many_lines',
      detail: `告示牌最多支持 ${MAX_SIGN_LINES} 行文字（当前 ${lines.length} 行）`,
      extra: { lineCount: lines.length, maxLines: MAX_SIGN_LINES },
    };
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.length > MAX_SIGN_LINE_LENGTH) {
      return {
        ok: false,
        reason: 'sign_line_too_long',
        detail: `告示牌第 ${i + 1} 行超过 ${MAX_SIGN_LINE_LENGTH} 字符上限（当前 ${line.length} 字符）`,
        extra: {
          lineIndex: i + 1,
          lineLength: line.length,
          maxLineLength: MAX_SIGN_LINE_LENGTH,
        },
      };
    }
  }

  return { ok: true, text: normalized, lines };
}

function isSignBlockWaxed(blk: McBlockView): boolean {
  const ent = Reflect.get(blk as object, 'entity');
  if (ent === null || ent === undefined || typeof ent !== 'object') return false;
  const waxed = Reflect.get(ent as object, 'is_waxed');
  if (waxed === true || waxed === 1) return true;
  if (waxed !== null && waxed !== undefined && typeof waxed === 'object') {
    const val = Reflect.get(waxed as object, 'value');
    if (val === 1 || val === true) return true;
  }
  return false;
}

/**
 * `update-sign-block`：受控向告示牌（`*_sign` / `*_hanging_sign`）正面或背面写入文字。
 * 遵循 Mineflayer 1.21.1 `bot.updateSign(block, text, back)` 约束：最多 4 行、每行最多 45 字符。
 */
export function updateSignBlock(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const pos = parseBlockPos(p['position'] ?? null);
    if (pos === null) return failure('invalid_position');

    const rawText = p['text'] !== undefined ? p['text'] : p['signText'];
    const parsedText = parseSignWriteText(rawText);
    if (!parsedText.ok) {
      const extraObj =
        parsedText.extra !== undefined &&
        parsedText.extra !== null &&
        typeof parsedText.extra === 'object' &&
        !Array.isArray(parsedText.extra)
          ? (parsedText.extra as Record<string, Json>)
          : {};
      return failure(parsedText.reason, {
        position: jsonPos(pos),
        detail: parsedText.detail,
        ...extraObj,
      });
    }

    const back = p['back'] === true || p['side'] === 'back';
    const timeoutMs =
      typeof p['timeoutMs'] === 'number' && Number.isFinite(p['timeoutMs']) && p['timeoutMs'] > 0
        ? Math.min(5000, p['timeoutMs'])
        : 2500;

    const selfPos = bot.entity?.position;
    if (selfPos === undefined) return invalidated('self_position_unavailable');

    const center: BlockPos = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
    const eyeDist = distanceTo({ x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z }, center);
    const dist = Math.min(distanceTo(selfPos, center), eyeDist);
    if (dist > MAX_INTERACT_DISTANCE) {
      return failure('block_too_far', {
        position: jsonPos(pos),
        distance: Number(dist.toFixed(2)),
        detail: `目标告示牌距离过远（${dist.toFixed(2)} > ${MAX_INTERACT_DISTANCE}）`,
      });
    }

    const blk = bot.blockAt(toVec3(bot, pos));
    if (blk === null) {
      return failure('block_not_found', {
        position: jsonPos(pos),
        detail: '目标位置方块不存在或区块未加载',
      });
    }

    const blockName = normalizeName(blk.name);
    if (!isSignBlockName(blockName)) {
      return failure('not_a_sign', {
        position: jsonPos(pos),
        blockName,
        detail: `目标方块 ${blockName || 'unknown'} 不是告示牌`,
      });
    }

    if (isSignBlockWaxed(blk)) {
      return failure('sign_not_writable', {
        position: jsonPos(pos),
        blockName,
        detail: '该告示牌已涂蜡锁定，无法写入文字',
      });
    }

    if (typeof bot.updateSign !== 'function') {
      return failure('update_sign_unavailable', {
        position: jsonPos(pos),
        blockName,
        detail: '当前环境不支持 updateSign 能力',
      });
    }

    if (typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(bot, toVec3(bot, center), ctx, 1_000);
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    const writeRes = await runWithTimeoutAndAbort(
      async () => {
        await Promise.resolve(bot.updateSign!(blk, parsedText.text, back));
      },
      timeoutMs,
      ctx,
    );
    if (!writeRes.ok) {
      if (writeRes.kind === 'interrupted') return interrupted(writeRes.reason);
      if (writeRes.kind === 'timeout') return timedOut('update_sign_timeout');
      const lower = writeRes.reason.toLowerCase();
      if (lower.includes('wax') || lower.includes('read-only') || lower.includes('not writable')) {
        return failure('sign_not_writable', {
          position: jsonPos(pos),
          blockName,
          detail: writeRes.reason,
        });
      }
      return failure(`update_sign_failed:${writeRes.reason}`, {
        position: jsonPos(pos),
        blockName,
        detail: writeRes.reason,
      });
    }

    return success({
      position: jsonPos(pos),
      blockName,
      back,
      lineCount: parsedText.lines.length,
      lines: [...parsedText.lines],
      signUpdated: true,
    });
  };
}
