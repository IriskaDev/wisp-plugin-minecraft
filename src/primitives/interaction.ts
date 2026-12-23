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
import { classifyMcEntity, syncBotQuickBarSlotToServer } from '../connection/bot-session.js';
import { appendIgnoreDangerHint } from '../runtime/supervisor.js';
import {
  lookAtWithTimeoutGuard,
  runWithTimeoutAndAbort,
  type TimeoutGuardResult,
} from './timeout-guard.js';
import { waitAbortable, type Json, type PrimitiveContext, type PrimitiveResult } from './types.js';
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

const RIDEABLE_VEHICLE_EXACT: ReadonlySet<string> = new Set([
  'boat',
  'chest_boat',
  'minecart',
  'horse',
  'donkey',
  'mule',
  'camel',
  'strider',
  'pig',
  'llama',
  'trader_llama',
  'skeleton_horse',
  'zombie_horse',
]);

/** 判断物品名是否为可放入水面的小船/木筏物品。 */
export function isBoatItemName(rawName: string | null | undefined): boolean {
  const norm = normalizeName(rawName);
  if (norm === '') return false;
  return (
    norm === 'boat' ||
    norm === 'chest_boat' ||
    norm.endsWith('_boat') ||
    norm.endsWith('_chest_boat') ||
    norm.endsWith('_raft') ||
    norm.endsWith('_chest_raft')
  );
}

/** 判断实体名称是否为可乘坐载具（小船、木筏、矿车、坐骑等）。 */
export function isRideableVehicleName(rawName: string | null | undefined): boolean {
  const norm = normalizeName(rawName);
  if (norm === '') return false;
  return (
    RIDEABLE_VEHICLE_EXACT.has(norm) ||
    norm.endsWith('_boat') ||
    norm.endsWith('_chest_boat') ||
    norm.endsWith('_raft') ||
    norm.endsWith('_chest_raft')
  );
}

function readVehEntityId(entity: unknown): number | null {
  if (entity === null || entity === undefined || typeof entity !== 'object') return null;
  const id = Reflect.get(entity, 'id');
  return typeof id === 'number' && Number.isFinite(id) ? id : null;
}

function readVehEntityName(entity: unknown): string {
  if (entity === null || entity === undefined || typeof entity !== 'object') return '';
  const name = Reflect.get(entity, 'name');
  if (typeof name === 'string' && name.trim() !== '') return normalizeName(name);
  const displayName = Reflect.get(entity, 'displayName');
  if (typeof displayName === 'string' && displayName.trim() !== '') return normalizeName(displayName);
  const type = Reflect.get(entity, 'type');
  return typeof type === 'string' ? normalizeName(type) : '';
}

function readVehEntityPos(entity: unknown): BlockPos | null {
  if (entity === null || entity === undefined || typeof entity !== 'object') return null;
  const pos = Reflect.get(entity, 'position');
  if (pos === null || pos === undefined || typeof pos !== 'object') return null;
  const x = Reflect.get(pos, 'x');
  const y = Reflect.get(pos, 'y');
  const z = Reflect.get(pos, 'z');
  if (
    typeof x === 'number' && Number.isFinite(x) &&
    typeof y === 'number' && Number.isFinite(y) &&
    typeof z === 'number' && Number.isFinite(z)
  ) {
    return { x, y, z };
  }
  return null;
}

function readVehPassengers(entity: unknown): readonly { readonly id: number | null; readonly name: string }[] {
  if (entity === null || entity === undefined || typeof entity !== 'object') return [];
  const raw = Reflect.get(entity, 'passengers');
  if (!Array.isArray(raw)) return [];
  const out: { readonly id: number | null; readonly name: string }[] = [];
  for (const p of raw) {
    if (p === null || p === undefined || typeof p !== 'object') continue;
    const username = Reflect.get(p, 'username');
    const name = typeof username === 'string' && username.trim() !== '' ? username.trim() : readVehEntityName(p);
    out.push({ id: readVehEntityId(p), name });
  }
  return out;
}

/** 读取当前角色是否正处于骑乘/乘船状态（带实体存活与物理距离健壮性校验，防止残留僵尸 bot.vehicle）。 */
export function readCurrentVehicleInfo(bot: McBotLike | null): {
  readonly inVehicle: boolean;
  readonly vehicleId: number | null;
  readonly vehicleName: string | null;
  readonly position: BlockPos | null;
  readonly passengerNames: readonly string[];
} {
  if (bot === null) {
    return { inVehicle: false, vehicleId: null, vehicleName: null, position: null, passengerNames: [] };
  }
  const vehicle = Reflect.get(bot as object, 'vehicle');
  if (vehicle === null || vehicle === undefined || typeof vehicle !== 'object') {
    return { inVehicle: false, vehicleId: null, vehicleName: null, position: null, passengerNames: [] };
  }
  const vehId = readVehEntityId(vehicle);
  const vehPos = readVehEntityPos(vehicle);
  const selfPos = bot.entity?.position;
  const entities = bot.entities;
  const clearStaleVehicle = (): void => {
    try {
      (bot as unknown as Record<string, unknown>)['vehicle'] = null;
      if (bot.entity && typeof bot.entity === 'object') {
        (bot.entity as unknown as Record<string, unknown>)['vehicle'] = null;
      }
    } catch {
      /* ignore readonly proxy */
    }
  };
  // 校验 1：若 bot.entities 已填充且该载具 ID 不复存在，说明载具已卸载/破坏，清理残留引用
  if (
    vehId !== null &&
    entities !== null &&
    entities !== undefined &&
    Object.keys(entities).length > 0 &&
    !Object.hasOwn(entities, String(vehId))
  ) {
    clearStaleVehicle();
    return { inVehicle: false, vehicleId: null, vehicleName: null, position: null, passengerNames: [] };
  }
  // 校验 2：物理上不可能坐在距离自身超过 4.2 格的船里，清理滞留的假在船状态
  if (selfPos !== undefined && vehPos !== null && distanceTo(selfPos, vehPos) > 4.2) {
    clearStaleVehicle();
    return { inVehicle: false, vehicleId: null, vehicleName: null, position: null, passengerNames: [] };
  }
  const selfId = readVehEntityId(bot.entity);
  const passengers = readVehPassengers(vehicle)
    .filter((p) => {
      if (p.id !== null && p.id === selfId) return false;
      if (
        p.id !== null &&
        entities !== null &&
        entities !== undefined &&
        Object.keys(entities).length > 0 &&
        !Object.hasOwn(entities, String(p.id))
      ) {
        return false;
      }
      return true;
    })
    .map((p) => p.name)
    .filter((n) => n !== '');
  return {
    inVehicle: true,
    vehicleId: vehId,
    vehicleName: readVehEntityName(vehicle) || 'vehicle',
    position: vehPos,
    passengerNames: passengers,
  };
}

function countInventoryBoats(bot: McBotLike, targetName: string): number {
  const inv = bot.inventory;
  if (inv === null || inv === undefined || typeof inv.items !== 'function') return 0;
  let total = 0;
  for (const it of inv.items()) {
    const n = normalizeName(it?.name);
    if (n === '') continue;
    if (targetName !== '' ? n === targetName : isBoatItemName(n)) {
      total += typeof it?.count === 'number' && Number.isFinite(it.count) ? it.count : 1;
    }
  }
  return total;
}

function findBoatInventoryItemName(bot: McBotLike, requested: string): string | null {
  const normReq = normalizeName(requested);
  if (normReq !== '') {
    if (!isBoatItemName(normReq)) return null;
    return bot.itemByName(normReq) !== null ? normReq : null;
  }
  const inv = bot.inventory;
  if (inv === null || inv === undefined || typeof inv.items !== 'function') return null;
  for (const it of inv.items()) {
    const n = normalizeName(it?.name);
    if (n !== '' && isBoatItemName(n)) return n;
  }
  return null;
}

function findNearbyBoatEntityIds(bot: McBotLike): Set<number> {
  const ids = new Set<number>();
  const entities = bot.entities;
  if (entities === null || entities === undefined) return ids;
  for (const ent of Object.values(entities)) {
    const id = readVehEntityId(ent);
    if (id === null) continue;
    const n = readVehEntityName(ent);
    if (isBoatItemName(n)) ids.add(id);
  }
  return ids;
}

function findNearestWaterSurfacePos(bot: McBotLike, selfPos: BlockPos, radius: number): BlockPos | null {
  const bx = Math.floor(selfPos.x);
  const by = Math.floor(selfPos.y);
  const bz = Math.floor(selfPos.z);
  let best: { readonly pos: BlockPos; readonly distSq: number } | null = null;
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      for (let dy = -2; dy <= 1; dy += 1) {
        const cx = bx + dx;
        const cy = by + dy;
        const cz = bz + dz;
        const blk = bot.blockAt(toVec3(bot, { x: cx, y: cy, z: cz }));
        if (blk === null) continue;
        const n = normalizeName(blk.name);
        if (n !== 'water' && n !== 'flowing_water') continue;
        const above = bot.blockAt(toVec3(bot, { x: cx, y: cy + 1, z: cz }));
        if (above !== null && above.boundingBox !== 'empty') continue;
        const dSq = (cx + 0.5 - selfPos.x) ** 2 + (cy + 0.9 - (selfPos.y + 1.62)) ** 2 + (cz + 0.5 - selfPos.z) ** 2;
        if (dSq <= 4.6 * 4.6 && (best === null || dSq < best.distSq)) {
          best = { pos: { x: cx, y: cy, z: cz }, distSq: dSq };
        }
      }
    }
  }
  return best?.pos ?? null;
}

/**
 * 原语：`place-boat`——装备背包内的小船/木筏，对准附近水面或指定坐标右键放下小船实体。
 */
export function placeBoat(bot: McBotLike) {
  return async (args: Json, ctx: PrimitiveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason ?? 'interrupted');

    const p: Record<string, Json> =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const selfPos = bot.entity?.position;
    if (selfPos === undefined) return invalidated('self_position_unavailable');

    const reqItem = typeof p['itemName'] === 'string' ? p['itemName'].trim() : '';
    const boatItemName = findBoatInventoryItemName(bot, reqItem);
    if (boatItemName === null) {
      return failure('no_boat_in_inventory', {
        detail: reqItem !== '' ? `背包里没有小船物品 ${reqItem}` : '背包里没有可放置的小船或木筏',
      });
    }

    let targetBlockPos = parseBlockPos((p['position'] ?? p['blockPos'] ?? p) as Json);
    if (targetBlockPos === null) {
      targetBlockPos = findNearestWaterSurfacePos(bot, selfPos, 4);
      if (targetBlockPos === null) {
        return failure('no_water_in_reach', {
          detail: '4 格触及范围内未找到可放船的开阔水面，请先靠近水边或传入水面坐标',
        });
      }
    }

    const lookCenter: BlockPos = {
      x: targetBlockPos.x + 0.5,
      y: targetBlockPos.y + 0.9,
      z: targetBlockPos.z + 0.5,
    };
    const eyeDist = distanceTo({ x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z }, lookCenter);
    if (eyeDist > MAX_INTERACT_DISTANCE + 0.5) {
      return failure('target_too_far', {
        position: jsonPos(targetBlockPos),
        distance: Number(eyeDist.toFixed(2)),
        detail: `目标水面距离过远（${eyeDist.toFixed(2)} 格），请先靠近水边再放船`,
      });
    }

    const equipFn = equipItem(bot);
    const eqRes = await equipFn({ itemName: boatItemName, destination: 'hand' }, ctx);
    if (eqRes.outcome !== 'success') {
      return eqRes;
    }

    const beforeIds = findNearbyBoatEntityIds(bot);
    const beforeCount = countInventoryBoats(bot, boatItemName);

    if (typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(bot, toVec3(bot, lookCenter), ctx, 1_000);
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    const checkSpawnedBoat = (): { readonly entityId: number | null; readonly name: string; readonly pos: BlockPos | null } | null => {
      const entities = bot.entities;
      if (entities !== null && entities !== undefined) {
        let bestNew: { readonly entityId: number; readonly name: string; readonly pos: BlockPos | null; readonly dist: number } | null = null;
        for (const ent of Object.values(entities)) {
          const id = readVehEntityId(ent);
          if (id === null || beforeIds.has(id)) continue;
          const n = readVehEntityName(ent);
          if (!isBoatItemName(n)) continue;
          const ePos = readVehEntityPos(ent);
          const d = ePos !== null ? distanceTo(ePos, lookCenter) : 0;
          if (d <= 6.5 && (bestNew === null || d < bestNew.dist)) {
            bestNew = { entityId: id, name: n, pos: ePos, dist: d };
          }
        }
        if (bestNew !== null) {
          return { entityId: bestNew.entityId, name: bestNew.name, pos: bestNew.pos };
        }
      }
      if (countInventoryBoats(bot, boatItemName) < beforeCount) {
        return { entityId: null, name: boatItemName, pos: targetBlockPos };
      }
      return null;
    };

    if (typeof bot.activateItem === 'function') {
      try {
        bot.activateItem(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return failure('boat_place_failed', { detail: msg });
      }
      try {
        if (typeof bot.deactivateItem === 'function') bot.deactivateItem();
      } catch {
        /* ignore */
      }
    }

    const deadline = Date.now() + Math.min(1_200, Math.max(300, ctx.remainingMs));
    while (Date.now() < deadline) {
      const stepAlive = ctx.checkAlive();
      if (!stepAlive.ok) return interrupted(stepAlive.reason ?? 'interrupted');
      const found = checkSpawnedBoat();
      if (found !== null) {
        return success({
          action: 'placed_boat',
          itemName: boatItemName,
          vehicleName: found.name,
          ...(found.entityId !== null ? { entityId: found.entityId } : {}),
          position: found.pos !== null ? jsonPos(found.pos) : jsonPos(targetBlockPos),
        });
      }
      await waitAbortable(80, ctx.signal);
      if (!ctx.checkAlive().ok) return interrupted('interrupted');
    }

    const refBlk = bot.blockAt(toVec3(bot, targetBlockPos));
    if (refBlk !== null && typeof bot.activateBlock === 'function') {
      await runWithTimeoutAndAbort(
        async () => {
          await bot.activateBlock!(refBlk, toVec3(bot, { x: 0, y: 1, z: 0 }));
        },
        1_000,
        ctx,
      );
      await waitAbortable(250, ctx.signal);
      if (!ctx.checkAlive().ok) return interrupted('interrupted');
      const found2 = checkSpawnedBoat();
      if (found2 !== null) {
        return success({
          action: 'placed_boat',
          itemName: boatItemName,
          vehicleName: found2.name,
          ...(found2.entityId !== null ? { entityId: found2.entityId } : {}),
          position: found2.pos !== null ? jsonPos(found2.pos) : jsonPos(targetBlockPos),
        });
      }
    }

    return failure('boat_place_failed', {
      itemName: boatItemName,
      position: jsonPos(targetBlockPos),
      detail: `未能将 ${boatItemName} 放入 (${targetBlockPos.x}, ${targetBlockPos.y}, ${targetBlockPos.z})，请确认目标为开阔水面且周围有空间`,
    });
  };
}

/**
 * 原语：`mount-vehicle`——登上附近的小船/木筏/矿车等载具（优先与指定玩家同乘未满的双人小船）。
 */
export function mountVehicle(bot: McBotLike) {
  return async (args: Json, ctx: PrimitiveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason ?? 'interrupted');

    if (typeof bot.mount !== 'function') {
      return failure('mount_unavailable', { detail: '当前环境不支持载具骑乘（bot.mount 不可用）' });
    }

    const p: Record<string, Json> =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const selfPos = bot.entity?.position;
    if (selfPos === undefined) return invalidated('self_position_unavailable');

    const requestedId =
      typeof p['entityId'] === 'number' && Number.isFinite(p['entityId'])
        ? Math.trunc(p['entityId'])
        : null;
    const preferPlayerRaw =
      typeof p['preferPlayerName'] === 'string' ? p['preferPlayerName'].trim().toLowerCase() : '';
    const maxDistance =
      typeof p['maxDistance'] === 'number' && Number.isFinite(p['maxDistance']) && p['maxDistance'] > 0
        ? Math.min(6.0, Math.max(2.0, p['maxDistance']))
        : 5.0;

    const currentVeh = readCurrentVehicleInfo(bot);
    if (currentVeh.inVehicle && (requestedId === null || currentVeh.vehicleId === requestedId)) {
      const alreadyWithPreferred =
        preferPlayerRaw === '' ||
        currentVeh.passengerNames.some((n) => n.toLowerCase() === preferPlayerRaw);
      if (alreadyWithPreferred) {
        return success({
          action: 'already_mounted',
          ...(currentVeh.vehicleId !== null ? { vehicleId: currentVeh.vehicleId } : {}),
          vehicleName: currentVeh.vehicleName ?? 'vehicle',
          ...(currentVeh.position !== null ? { position: jsonPos(currentVeh.position) } : {}),
          ridingWith: [...currentVeh.passengerNames],
        });
      }
      // 当前坐在空船/另一艘船上，但指定要与 preferPlayerName 同乘，先下船再登目标船
      if (typeof bot.dismount === 'function') {
        try {
          bot.dismount();
        } catch {
          /* ignore */
        }
        await waitAbortable(220, ctx.signal);
        if (!ctx.checkAlive().ok) return interrupted('interrupted');
      }
    }

    const entities = bot.entities;
    if (entities === null || entities === undefined) {
      return failure('no_vehicle_nearby', { detail: '附近没有找到可乘坐的小船或载具' });
    }

    let chosen: {
      readonly entity: unknown;
      readonly id: number;
      readonly name: string;
      readonly pos: BlockPos;
      readonly dist: number;
      readonly score: number;
      readonly passengerNames: readonly string[];
    } | null = null;

    const selfId = readVehEntityId(bot.entity);
    for (const ent of Object.values(entities)) {
      const id = readVehEntityId(ent);
      if (id === null || id === selfId) continue;
      const name = readVehEntityName(ent);
      if (!isRideableVehicleName(name)) continue;
      if (requestedId !== null && id !== requestedId) continue;
      const ePos = readVehEntityPos(ent);
      if (ePos === null) continue;
      const dist = distanceTo(selfPos, ePos);
      if (dist > maxDistance) continue;

      const passengers = readVehPassengers(ent).filter((ps) => {
        if (ps.id !== null && Object.keys(entities).length > 0 && !Object.hasOwn(entities, String(ps.id))) {
          return false;
        }
        if (ps.id !== null && Object.hasOwn(entities, String(ps.id))) {
          const pPos = readVehEntityPos(entities[String(ps.id)]);
          if (pPos !== null && distanceTo(pPos, ePos) > 4.2) return false;
        }
        return true;
      });
      const isBoat = isBoatItemName(name);
      const seatCap = isBoat ? 2 : 1;
      if (passengers.length >= seatCap) continue;

      const passengerNames = passengers.map((ps) => ps.name).filter((n) => n !== '');
      const hasPreferredPlayer =
        preferPlayerRaw !== '' &&
        passengerNames.some((n) => n.toLowerCase() === preferPlayerRaw);
      const score = (hasPreferredPlayer ? -100 : 0) + (isBoat ? -10 : 0) + dist;
      if (chosen === null || score < chosen.score) {
        chosen = { entity: ent, id, name, pos: ePos, dist, score, passengerNames };
      }
    }

    if (chosen === null) {
      return failure('no_vehicle_nearby', {
        detail: `${maxDistance.toFixed(1)} 格内未找到有空位的可乘坐小船或载具`,
      });
    }

    if (typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(
        bot,
        toVec3(bot, { x: chosen.pos.x, y: chosen.pos.y + 0.3, z: chosen.pos.z }),
        ctx,
        1_000,
      );
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    try {
      bot.mount(chosen.entity);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return failure('mount_failed', { vehicleId: chosen.id, vehicleName: chosen.name, detail: msg });
    }

    const deadline = Date.now() + Math.min(1_200, Math.max(300, ctx.remainingMs));
    while (Date.now() < deadline) {
      const stepAlive = ctx.checkAlive();
      if (!stepAlive.ok) return interrupted(stepAlive.reason ?? 'interrupted');
      const nowVeh = readCurrentVehicleInfo(bot);
      if (nowVeh.inVehicle) {
        return success({
          action: 'mounted',
          ...(nowVeh.vehicleId !== null ? { vehicleId: nowVeh.vehicleId } : { vehicleId: chosen.id }),
          vehicleName: nowVeh.vehicleName ?? chosen.name,
          position: jsonPos(nowVeh.position ?? chosen.pos),
          ridingWith: [...(nowVeh.passengerNames.length > 0 ? nowVeh.passengerNames : chosen.passengerNames)],
        });
      }
      await waitAbortable(80, ctx.signal);
      if (!ctx.checkAlive().ok) return interrupted('interrupted');
    }

    return failure('mount_timeout', {
      vehicleId: chosen.id,
      vehicleName: chosen.name,
      position: jsonPos(chosen.pos),
      detail: `尝试登上 ${chosen.name} 未收到服务端上船确认（可能座位已满、被阻挡或船已移远）`,
    });
  };
}

/**
 * 原语：`dismount-vehicle`——离开当前所乘小船/载具。
 */
export function dismountVehicle(bot: McBotLike) {
  return async (_args: Json, ctx: PrimitiveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason ?? 'interrupted');

    const cur = readCurrentVehicleInfo(bot);
    if (!cur.inVehicle) {
      return success({ action: 'already_dismounted' });
    }
    if (typeof bot.dismount !== 'function') {
      return failure('dismount_unavailable', { detail: '当前环境不支持下船（bot.dismount 不可用）' });
    }

    try {
      bot.dismount();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return failure('dismount_failed', { detail: msg });
    }

    const startMs = Date.now();
    let sneakFallbackSent = false;
    const deadline = startMs + Math.min(1_000, Math.max(300, ctx.remainingMs));
    while (Date.now() < deadline) {
      const stepAlive = ctx.checkAlive();
      if (!stepAlive.ok) return interrupted(stepAlive.reason ?? 'interrupted');
      if (!readCurrentVehicleInfo(bot).inVehicle) {
        const pNow = bot.entity?.position;
        return success({
          action: 'dismounted',
          ...(pNow !== undefined ? { position: jsonPos(pNow) } : {}),
        });
      }
      // 1.21.1 双保险：250ms 未见下船则补发短潜行脉冲触发服务端下船
      if (!sneakFallbackSent && Date.now() - startMs >= 250 && typeof bot.setControlState === 'function') {
        sneakFallbackSent = true;
        try {
          bot.setControlState('sneak', true);
          await waitAbortable(110, ctx.signal);
          bot.setControlState('sneak', false);
        } catch {
          /* ignore */
        }
        if (!ctx.checkAlive().ok) return interrupted('interrupted');
        continue;
      }
      await waitAbortable(70, ctx.signal);
      if (!ctx.checkAlive().ok) return interrupted('interrupted');
    }

    return failure('dismount_timeout', { detail: '尝试下船未收到服务端确认' });
  };
}

function readInventoryItemCountMap(bot: McBotLike): Map<string, number> {
  const counts = new Map<string, number>();
  const items = bot.inventory?.items?.();
  if (!Array.isArray(items)) return counts;
  for (const it of items) {
    if (!it || typeof it.name !== 'string') continue;
    const raw = it.name.trim().toLowerCase();
    const clean = raw.startsWith('minecraft:') ? raw.slice('minecraft:'.length) : raw;
    if (clean === '') continue;
    const cnt = typeof it.count === 'number' && Number.isFinite(it.count) ? Math.max(0, Math.floor(it.count)) : 0;
    if (cnt <= 0) continue;
    counts.set(clean, (counts.get(clean) ?? 0) + cnt);
  }
  return counts;
}

function findReachableFishingWater(bot: McBotLike, selfPos: BlockPos, maxRadius: number): BlockPos | null {
  const r = Math.max(2, Math.min(10, Math.floor(maxRadius)));
  const fx = Math.floor(selfPos.x);
  const fy = Math.floor(selfPos.y);
  const fz = Math.floor(selfPos.z);
  let best: { readonly pos: BlockPos; readonly score: number } | null = null;
  for (let dx = -r; dx <= r; dx += 1) {
    for (let dz = -r; dz <= r; dz += 1) {
      const hDist = Math.hypot(dx, dz);
      if (hDist < 1.2 || hDist > r + 0.5) continue;
      for (let dy = -8; dy <= 1; dy += 1) {
        const pos: BlockPos = { x: fx + dx, y: fy + dy, z: fz + dz };
        const blk = bot.blockAt(toVec3(bot, pos));
        if (blk === null) continue;
        const bName = (blk.name ?? '').trim().toLowerCase().replace(/^minecraft:/, '');
        if (bName !== 'water' && bName !== 'flowing_water') continue;
        const above1 = bot.blockAt(toVec3(bot, { x: pos.x, y: pos.y + 1, z: pos.z }));
        const above2 = bot.blockAt(toVec3(bot, { x: pos.x, y: pos.y + 2, z: pos.z }));
        const a1 = (above1?.name ?? 'air').trim().toLowerCase().replace(/^minecraft:/, '');
        const a2 = (above2?.name ?? 'air').trim().toLowerCase().replace(/^minecraft:/, '');
        if ((a1 !== 'air' && a1 !== 'cave_air') || (a2 !== 'air' && a2 !== 'cave_air')) continue;
        let waterNeighbors = 0;
        let farmlandNeighbors = 0;
        for (const [nx, nz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          const nb = bot.blockAt(toVec3(bot, { x: pos.x + nx, y: pos.y, z: pos.z + nz }));
          const nName = (nb?.name ?? '').trim().toLowerCase().replace(/^minecraft:/, '');
          if (nName === 'water' || nName === 'flowing_water') waterNeighbors += 1;
          else if (nName === 'farmland') farmlandNeighbors += 1;
        }
        const isSource = isWaterSourceBlock(blk);
        // 优先开阔河湖水源（支持从高岸/钓亭向下垂钓），重罚 1×1 孤立小水坑与紧贴耕地的灌溉水格
        const isolatedPenalty = waterNeighbors === 0 ? 12 : waterNeighbors === 1 ? 4 : 0;
        const idealDistPenalty = Math.abs(hDist - 3.8) * 1.1;
        const score =
          idealDistPenalty -
          waterNeighbors * 1.6 -
          (isSource ? 1.5 : 0) +
          Math.abs(dy + 1) * 0.35 +
          isolatedPenalty +
          farmlandNeighbors * 15;
        if (best === null || score < best.score) {
          best = { pos, score };
        }
      }
    }
  }
  return best?.pos ?? null;
}

function collectNearbyBobberIds(bot: McBotLike, selfPos: BlockPos): Set<string> {
  const ids = new Set<string>();
  const entities = bot.entities;
  if (!entities || typeof entities !== 'object') return ids;
  for (const [key, raw] of Object.entries(entities)) {
    if (!raw || typeof raw !== 'object') continue;
    const nameRaw = Reflect.get(raw, 'name');
    const name = typeof nameRaw === 'string' ? nameRaw.trim().toLowerCase().replace(/^minecraft:/, '') : '';
    if (name !== 'fishing_bobber') continue;
    const pos = Reflect.get(raw, 'position');
    if (pos && typeof pos === 'object') {
      const px = Number(Reflect.get(pos, 'x'));
      const py = Number(Reflect.get(pos, 'y'));
      const pz = Number(Reflect.get(pos, 'z'));
      if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
        if (Math.hypot(px - selfPos.x, py - selfPos.y, pz - selfPos.z) <= 32) {
          const entId = Reflect.get(raw, 'id');
          ids.add(entId !== undefined && entId !== null ? String(entId) : key);
        }
      }
    }
  }
  return ids;
}

function findNewBobberAfterCast(
  bot: McBotLike,
  selfPos: BlockPos,
  preExistingIds: ReadonlySet<string>,
): { readonly pos: BlockPos; readonly vy: number } | null {
  const entities = bot.entities;
  if (!entities || typeof entities !== 'object') return null;
  for (const [key, raw] of Object.entries(entities)) {
    if (!raw || typeof raw !== 'object') continue;
    const nameRaw = Reflect.get(raw, 'name');
    const name = typeof nameRaw === 'string' ? nameRaw.trim().toLowerCase().replace(/^minecraft:/, '') : '';
    if (name !== 'fishing_bobber') continue;
    const entId = Reflect.get(raw, 'id');
    const idKey = entId !== undefined && entId !== null ? String(entId) : key;
    if (preExistingIds.has(idKey)) continue;
    const pos = Reflect.get(raw, 'position');
    if (pos && typeof pos === 'object') {
      const px = Number(Reflect.get(pos, 'x'));
      const py = Number(Reflect.get(pos, 'y'));
      const pz = Number(Reflect.get(pos, 'z'));
      if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
        if (Math.hypot(px - selfPos.x, py - selfPos.y, pz - selfPos.z) <= 32) {
          const vel = Reflect.get(raw, 'velocity');
          const vyRaw = vel && typeof vel === 'object' ? Number(Reflect.get(vel, 'y')) : 0;
          return {
            pos: { x: px, y: py, z: pz },
            vy: Number.isFinite(vyRaw) ? vyRaw : 0,
          };
        }
      }
    }
  }
  return null;
}

function isBobberInWater(
  bot: McBotLike,
  pos: BlockPos,
): { readonly inWater: boolean; readonly blockName: string } {
  const readName = (x: number, y: number, z: number): string => {
    const blk = bot.blockAt(toVec3(bot, { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }));
    return (blk?.name ?? 'air').trim().toLowerCase().replace(/^minecraft:/, '');
  };
  const atPos = readName(pos.x, pos.y, pos.z);
  if (atPos === 'water' || atPos === 'flowing_water') {
    return { inWater: true, blockName: atPos };
  }
  const justBelow = readName(pos.x, pos.y - 0.35, pos.z);
  if (justBelow === 'water' || justBelow === 'flowing_water') {
    return { inWater: true, blockName: justBelow };
  }
  const surfaceMargin = readName(pos.x, pos.y - 0.85, pos.z);
  const ground = justBelow !== 'air' && justBelow !== 'cave_air' ? justBelow : surfaceMargin;
  return { inWater: false, blockName: ground };
}

function computeFishingAimTarget(
  bot: McBotLike,
  selfPos: BlockPos,
  waterPos: BlockPos,
  attempt: number,
): Vec3 {
  let tx = waterPos.x + 0.5;
  let tz = waterPos.z + 0.5;
  const dx = tx - selfPos.x;
  const dz = tz - selfPos.z;
  const horiz = Math.hypot(dx, dz);
  if (horiz > 0.01) {
    const ux = dx / horiz;
    const uz = dz / horiz;
    const maxStep = attempt >= 1 ? 3 : 2;
    for (let step = 1; step <= maxStep; step += 1) {
      const cx = Math.floor(waterPos.x + 0.5 + ux * step);
      const cz = Math.floor(waterPos.z + 0.5 + uz * step);
      const blk = bot.blockAt(toVec3(bot, { x: cx, y: waterPos.y, z: cz }));
      const bName = (blk?.name ?? '').trim().toLowerCase().replace(/^minecraft:/, '');
      if (bName !== 'water' && bName !== 'flowing_water') break;
      const above = bot.blockAt(toVec3(bot, { x: cx, y: waterPos.y + 1, z: cz }));
      const aName = (above?.name ?? 'air').trim().toLowerCase().replace(/^minecraft:/, '');
      if (aName !== 'air' && aName !== 'cave_air') break;
      tx = cx + 0.5;
      tz = cz + 0.5;
    }
  }
  const hDist = Math.hypot(tx - selfPos.x, tz - selfPos.z);
  const bankDrop = Math.max(0, selfPos.y - waterPos.y);
  const lift = Math.min(5.2, hDist * 0.28 + bankDrop * 0.42 + attempt * 1.15);
  return new Vec3(tx, waterPos.y + 0.85 + lift, tz);
}

const MAX_BOBBER_CAST_ATTEMPTS = 3;

function hasActiveFishingBobberNear(bot: McBotLike, selfPos: BlockPos): boolean {
  return collectNearbyBobberIds(bot, selfPos).size > 0;
}

/**
 * 原语：`cast-fishing`——使用钓鱼竿面向开阔水面抛竿并等待咬钩收竿。
 * 自动抬高抛物线并朝河心延伸瞄准，抛竿后校验新增浮漂是否真落水（忽略同伴既有浮漂），
 * 若挂在岸边方块上则自动收线重抛；支持毫秒级中断收线清理，防止中断/超时后浮漂悬留在水面。
 */
export function castFishing(bot: McBotLike) {
  return async (args: Json, ctx: PrimitiveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason ?? 'interrupted');

    const p =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const selfPos = bot.entity?.position;
    if (!selfPos) return failure('self_position_unavailable');

    const heldClean = (bot.heldItem?.name ?? '').trim().toLowerCase().replace(/^minecraft:/, '');
    const rodInBag = heldClean === 'fishing_rod' ? bot.heldItem : bot.itemByName('fishing_rod');
    if (rodInBag === null || rodInBag === undefined) {
      return failure('no_fishing_rod', {
        detail: '背包里没有钓鱼竿（fishing_rod），需要 3 根木棍和 2 根线在工作台合成',
      });
    }

    if (typeof bot.fish !== 'function') {
      return failure('fish_unavailable', {
        detail: '当前环境不支持钓鱼（bot.fish 不可用）',
      });
    }

    const searchRadius =
      typeof p['radius'] === 'number' && Number.isFinite(p['radius'])
        ? Math.max(2, Math.min(10, Math.floor(p['radius'])))
        : 9;
    const explicitPos = parseBlockPos((p['position'] ?? p) as Json);
    let waterPos: BlockPos | null = null;
    if (explicitPos !== null) {
      const hDist = Math.hypot(explicitPos.x + 0.5 - selfPos.x, explicitPos.z + 0.5 - selfPos.z);
      const dy = explicitPos.y - selfPos.y;
      const dist = distanceTo(selfPos, {
        x: explicitPos.x + 0.5,
        y: explicitPos.y + 0.5,
        z: explicitPos.z + 0.5,
      });
      if (dist <= 12.5 && hDist <= 10.5 && dy >= -8.5 && dy <= 2.5) {
        const blk = bot.blockAt(toVec3(bot, explicitPos));
        const bName = (blk?.name ?? '').trim().toLowerCase().replace(/^minecraft:/, '');
        if (bName === 'water' || bName === 'flowing_water') {
          waterPos = explicitPos;
        }
      }
    }
    if (waterPos === null) {
      waterPos = findReachableFishingWater(bot, selfPos, searchRadius);
    }
    if (waterPos === null) {
      return failure('no_water_nearby', {
        detail: `附近 ${searchRadius} 格内未找到上方开阔的可抛竿水面，请先走到河边或湖岸干地再钓鱼`,
      });
    }

    if (heldClean !== 'fishing_rod') {
      const eqRes = await equipItem(bot)({ itemName: 'fishing_rod', destination: 'hand' }, ctx);
      if (eqRes.outcome !== 'success') {
        return failure(eqRes.reason ?? 'equip_fishing_rod_failed', {
          detail: '装备钓鱼竿失败',
        });
      }
    }

    const aliveAfterEquip = ctx.checkAlive();
    if (!aliveAfterEquip.ok) return interrupted(aliveAfterEquip.reason ?? 'interrupted');

    const beforeInv = readInventoryItemCountMap(bot);
    const castTimeoutMs =
      typeof p['timeoutMs'] === 'number' && Number.isFinite(p['timeoutMs'])
        ? Math.max(2_000, Math.min(60_000, Math.floor(p['timeoutMs'])))
        : Math.max(2_000, Math.min(45_000, ctx.remainingMs - 1_200));
    const castDeadline = Date.now() + castTimeoutMs;

    const readAliveAbortReason = (): string => {
      const aliveCheck = ctx.checkAlive();
      return !aliveCheck.ok ? aliveCheck.reason : 'interrupted';
    };

    let lastLandedOn = 'ground';
    for (let attempt = 0; attempt < MAX_BOBBER_CAST_ATTEMPTS; attempt += 1) {
      const curSelfPos = bot.entity?.position ?? selfPos;
      if (attempt === 1) {
        waterPos = findReachableFishingWater(bot, curSelfPos, searchRadius) ?? waterPos;
      }

      const aimTarget = computeFishingAimTarget(bot, curSelfPos, waterPos, attempt);
      const lookRes = await lookAtWithTimeoutGuard(bot, aimTarget, ctx, 1_000, { force: true });
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);

      const attemptRemainingMs = Math.max(500, castDeadline - Date.now());
      const preBobbers = collectNearbyBobberIds(bot, curSelfPos);

      const fishState: {
        kind: 'caught' | 'timeout' | 'aborted' | 'error' | 'missed_water';
        abortReason: string;
        errorDetail: string;
        landedOn: string;
      } = {
        kind: 'caught',
        abortReason: 'interrupted',
        errorDetail: '',
        landedOn: '',
      };
      let timerId: ReturnType<typeof setTimeout> | null = null;
      let bobberTimerId: ReturnType<typeof setTimeout> | null = null;
      let onAbort: (() => void) | null = null;

      const fishPromise = Promise.resolve().then(() => bot.fish!());
      // 防止在提前退出（超时/中断/落岸重抛）后底层 promise 迟到 reject 触发 UnhandledRejection
      fishPromise.catch(() => {});

      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            if (timerId !== null) {
              clearTimeout(timerId);
              timerId = null;
            }
            if (bobberTimerId !== null) {
              clearTimeout(bobberTimerId);
              bobberTimerId = null;
            }
            if (onAbort !== null && ctx.signal) {
              ctx.signal.removeEventListener('abort', onAbort);
              onAbort = null;
            }
            fn();
          };

          if (ctx.signal?.aborted) {
            fishState.kind = 'aborted';
            fishState.abortReason = readAliveAbortReason();
            finish(() => resolve());
            return;
          }
          onAbort = () => {
            fishState.kind = 'aborted';
            fishState.abortReason = readAliveAbortReason();
            finish(() => resolve());
          };
          ctx.signal?.addEventListener('abort', onAbort, { once: true });

          timerId = setTimeout(() => {
            fishState.kind = 'timeout';
            finish(() => resolve());
          }, attemptRemainingMs);

          const checkBobberLanding = (allowRetryWhileFalling: boolean): void => {
            if (settled) return;
            const livePos = bot.entity?.position ?? curSelfPos;
            const bobber = findNewBobberAfterCast(bot, livePos, preBobbers);
            if (bobber === null) return;
            const check = isBobberInWater(bot, bobber.pos);
            if (check.inWater) return;
            if (allowRetryWhileFalling && Math.abs(bobber.vy) >= 0.08) {
              bobberTimerId = setTimeout(() => checkBobberLanding(false), 450);
              return;
            }
            fishState.kind = 'missed_water';
            fishState.landedOn = check.blockName;
            finish(() => resolve());
          };

          if (attemptRemainingMs >= 2_200) {
            bobberTimerId = setTimeout(() => checkBobberLanding(true), 1_500);
          }

          fishPromise.then(
            () => {
              fishState.kind = 'caught';
              finish(() => resolve());
            },
            (err) => {
              fishState.kind = 'error';
              fishState.errorDetail = err instanceof Error ? err.message : String(err);
              finish(() => reject(err));
            },
          );
        });
      } catch {
        /* handled via fishState.kind */
      } finally {
        if (timerId !== null) clearTimeout(timerId);
        if (bobberTimerId !== null) clearTimeout(bobberTimerId);
        if (onAbort !== null && ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
      }

      const retractLineIfActive = (): void => {
        try {
          const curPos = bot.entity?.position ?? curSelfPos;
          const curHeld = (bot.heldItem?.name ?? '').trim().toLowerCase().replace(/^minecraft:/, '');
          if (curHeld === 'fishing_rod' && (hasActiveFishingBobberNear(bot, curPos) || fishState.kind !== 'caught')) {
            if (typeof bot.activateItem === 'function') {
              bot.activateItem(false);
            }
          }
        } catch {
          /* ignore cleanup error */
        }
      };

      const alivePostFish = ctx.checkAlive();
      if (fishState.kind === 'aborted' || !alivePostFish.ok) {
        retractLineIfActive();
        return interrupted(!alivePostFish.ok ? alivePostFish.reason : fishState.abortReason);
      }
      if (fishState.kind === 'missed_water') {
        lastLandedOn = fishState.landedOn || 'ground';
        retractLineIfActive();
        if (attempt + 1 < MAX_BOBBER_CAST_ATTEMPTS && castDeadline - Date.now() >= 2_500) {
          await waitAbortable(350, ctx.signal);
          const aliveRetry = ctx.checkAlive();
          if (!aliveRetry.ok) return interrupted(aliveRetry.reason);
          continue;
        }
        return failure('bobber_missed_water', {
          position: jsonPos(waterPos),
          landedOn: lastLandedOn,
          attempts: attempt + 1,
          detail: `连续抛竿 ${attempt + 1} 次浮漂都落在了岸边方块（${lastLandedOn}）上没入水，请换个离河沿更近、前方无遮挡的岸边站位再钓`,
        });
      }
      if (fishState.kind === 'timeout') {
        retractLineIfActive();
        return failure('fishing_bite_timeout', {
          position: jsonPos(waterPos),
          waitedMs: castTimeoutMs,
          detail: `等待 ${(castTimeoutMs / 1000).toFixed(0)} 秒暂未等到鱼咬钩，已安全收竿`,
        });
      }
      if (fishState.kind === 'error') {
        retractLineIfActive();
        return failure('fishing_failed', {
          position: jsonPos(waterPos),
          detail: fishState.errorDetail || '钓鱼过程意外中断',
        });
      }
      break;
    }

    // 鱼咬钩收竿后短等飞向玩家的战利品入包，统计真实收获增量
    const catchDeadline = Date.now() + Math.min(750, Math.max(150, ctx.remainingMs));
    let caughtEntries: Array<{ readonly itemName: string; readonly count: number }> = [];
    while (Date.now() < catchDeadline) {
      const afterInv = readInventoryItemCountMap(bot);
      const diff: Array<{ readonly itemName: string; readonly count: number }> = [];
      for (const [name, afterCnt] of afterInv.entries()) {
        const prevCnt = beforeInv.get(name) ?? 0;
        if (afterCnt > prevCnt) {
          diff.push({ itemName: name, count: afterCnt - prevCnt });
        }
      }
      if (diff.length > 0) {
        caughtEntries = diff;
        break;
      }
      await waitAbortable(80, ctx.signal);
      const aliveWait = ctx.checkAlive();
      if (!aliveWait.ok) return interrupted(aliveWait.reason);
    }

    const totalCaughtCount = caughtEntries.reduce((sum, e) => sum + e.count, 0);
    return success({
      action: totalCaughtCount > 0 ? 'caught' : 'reeled_in',
      position: jsonPos(waterPos),
      caught: caughtEntries.map((e) => ({ itemName: e.itemName, count: e.count })),
      totalCaughtCount,
      ...(totalCaughtCount === 0 ? { needsDropPickup: true } : {}),
    });
  };
}

const MAX_ENTITY_INTERACT_DISTANCE = 4.6;
const HAZARDOUS_ENTITY_INTERACT_ITEMS: ReadonlySet<string> = new Set([
  'lava_bucket',
  'flint_and_steel',
  'fire_charge',
  'tnt',
  'end_crystal',
]);

function readMetaSlotValue(meta: unknown, index: number): unknown {
  if (meta === null || meta === undefined || typeof meta !== 'object') return undefined;
  if (Array.isArray(meta)) return meta[index];
  return (meta as Record<string, unknown>)[String(index)];
}

function readEntityTextComponent(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed !== '' ? trimmed : null;
  }
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec['text'] === 'string' && rec['text'].trim() !== '') {
      return rec['text'].trim();
    }
    const val = rec['value'];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
    if (val !== null && typeof val === 'object') {
      const inner = readEntityTextComponent(val);
      if (inner !== null) return inner;
    }
    const toStr = rec['toString'];
    if (typeof toStr === 'function') {
      try {
        const rendered = (toStr as () => unknown).call(value);
        if (typeof rendered === 'string' && rendered !== '[object Object]' && rendered.trim() !== '') {
          return rendered.trim();
        }
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/**
 * 判断物品是否带有铁砧改名后的自定义名称（兼容 Mineflayer 1.20.5+ `components` / `componentMap` 与旧版 NBT）。
 */
export function hasItemCustomName(item: unknown): boolean {
  if (item === null || item === undefined || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
  if (typeof rec['customName'] === 'string' && rec['customName'].trim() !== '') return true;
  if (rec['customName'] !== null && rec['customName'] !== undefined && typeof rec['customName'] === 'object') {
    if (readEntityTextComponent(rec['customName']) !== null) return true;
  }
  const compMap = rec['componentMap'];
  if (compMap !== null && compMap !== undefined && typeof compMap === 'object') {
    const getter = Reflect.get(compMap, 'get');
    if (typeof getter === 'function') {
      try {
        const got = (getter as (k: string) => unknown).call(compMap, 'custom_name');
        if (got !== undefined && got !== null && got !== false) {
          if (typeof got !== 'object' || Object.keys(got as object).length > 0) return true;
        }
      } catch {
        /* ignore */
      }
    }
  }
  if (Array.isArray(rec['components'])) {
    for (const c of rec['components']) {
      if (c === null || c === undefined || typeof c !== 'object') continue;
      const cRec = c as Record<string, unknown>;
      const t = typeof cRec['type'] === 'string' ? cRec['type'].toLowerCase() : '';
      if ((t === 'custom_name' || t === 'minecraft:custom_name') && cRec['data'] !== undefined && cRec['data'] !== null) {
        return true;
      }
    }
  }
  const nbt = rec['nbt'];
  if (nbt !== null && nbt !== undefined && typeof nbt === 'object') {
    const nbtVal = (nbt as Record<string, unknown>)['value'];
    if (nbtVal !== null && nbtVal !== undefined && typeof nbtVal === 'object') {
      const display = (nbtVal as Record<string, unknown>)['display'];
      if (display !== null && display !== undefined && typeof display === 'object') {
        const dVal = (display as Record<string, unknown>)['value'];
        if (dVal !== null && dVal !== undefined && typeof dVal === 'object') {
          const nameTag = (dVal as Record<string, unknown>)['Name'];
          if (nameTag !== null && nameTag !== undefined && typeof nameTag === 'object') {
            const nameVal = (nameTag as Record<string, unknown>)['value'];
            if (typeof nameVal === 'string' && nameVal.trim() !== '') return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * 读取实体当前的驯服、坐立与自定义名称状态。
 */
export function readEntityTameSitState(
  entity: unknown,
  normName: string,
): { readonly tamed: boolean; readonly sitting: boolean; readonly customName: string | null } {
  if (entity === null || entity === undefined || typeof entity !== 'object') {
    return { tamed: false, sitting: false, customName: null };
  }
  const rec = entity as Record<string, unknown>;
  const meta = rec['metadata'];
  let tamed = rec['tamed'] === true || rec['isTamed'] === true;
  let sitting = rec['sitting'] === true;
  if (normName === 'wolf' || normName === 'cat' || normName === 'parrot') {
    const tameRaw = readMetaSlotValue(meta, 17);
    const tameByte = typeof tameRaw === 'number' && Number.isFinite(tameRaw) ? tameRaw : 0;
    const ownerUuid = readMetaSlotValue(meta, 18);
    if ((tameByte & 0x04) !== 0 || (ownerUuid !== undefined && ownerUuid !== null && ownerUuid !== '')) {
      tamed = true;
    }
    if ((tameByte & 0x01) !== 0) {
      sitting = true;
    }
  }
  if (rec['owner'] !== undefined && rec['owner'] !== null && rec['owner'] !== '') {
    tamed = true;
  }
  let customName: string | null = null;
  const getCustomName = rec['getCustomName'];
  if (typeof getCustomName === 'function') {
    try {
      customName = readEntityTextComponent((getCustomName as () => unknown).call(entity));
    } catch {
      /* ignore */
    }
  }
  if (customName === null) customName = readEntityTextComponent(rec['customName']);
  if (customName === null) customName = readEntityTextComponent(readMetaSlotValue(meta, 2));
  return { tamed, sitting, customName };
}

function readTotalInventoryItemCount(bot: McBotLike, itemName: string): number {
  if (itemName === '' || itemName === 'hand') return 0;
  const target = normalizeName(itemName);
  const inv = bot.inventory;
  if (!inv || typeof inv.items !== 'function') return 0;
  let sum = 0;
  for (const it of inv.items()) {
    if (!it || typeof it.name !== 'string') continue;
    if (normalizeName(it.name) === target && typeof it.count === 'number' && Number.isFinite(it.count)) {
      sum += Math.max(0, Math.floor(it.count));
    }
  }
  return sum;
}

/**
 * 原语：`interact-entity`——持指定物品或空手右键交互非玩家生物实体。
 *
 * 覆盖驯狼/驯猫、切宠物坐下/站起、喂动物繁殖、剪羊毛、挤牛奶、刷犰狳鳞甲、穿狼铠、拴绳及已刻字命名牌命名。
 * 安全硬约束：永拒真人玩家（`cannot_interact_player`），默认拦截敌对目标与高危物品，拒绝未在铁砧刻字的空白命名牌。
 */
export function interactEntity(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const rawHandle = p['handle'];
    const handleStr =
      typeof rawHandle === 'string'
        ? rawHandle.trim()
        : typeof rawHandle === 'number' && Number.isFinite(rawHandle)
          ? String(Math.floor(rawHandle))
          : '';
    const rawSpecies = [p['species'], p['entityName'], p['target']]
      .find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? '';
    const wantedSpecies = normalizeName(rawSpecies).replace(/[\s-]+/g, '_');
    const rawItemInput = typeof p['itemName'] === 'string' && p['itemName'].trim() !== ''
      ? normalizeName(p['itemName'])
      : null;
    const bareHand = p['bareHand'] === true;
    const ignoreDanger = p['ignoreDanger'] === true;

    const selfEntity = bot.entity as { readonly id?: number; readonly position?: BlockPos } | null;
    const selfPos = selfEntity?.position ?? null;
    const selfId =
      selfEntity !== null && typeof selfEntity.id === 'number' && Number.isFinite(selfEntity.id)
        ? Math.floor(selfEntity.id)
        : null;

    let targetEntity: unknown = null;
    let targetId: number | null = null;
    if (handleStr !== '') {
      const parsedId = Number.parseInt(handleStr, 10);
      if (Number.isFinite(parsedId) && String(parsedId) === handleStr) {
        const byId = bot.entityById(parsedId);
        if (byId !== null && byId !== undefined) {
          targetEntity = byId;
          targetId = parsedId;
        }
      }
      if (targetEntity === null && bot.entities && Object.hasOwn(bot.entities, handleStr)) {
        targetEntity = bot.entities[handleStr] ?? null;
        if (targetEntity !== null && typeof targetEntity === 'object') {
          const eid = (targetEntity as Record<string, unknown>)['id'];
          targetId = typeof eid === 'number' && Number.isFinite(eid) ? Math.floor(eid) : null;
        }
      }
    } else if (bot.entities && selfPos !== null) {
      let bestDist = Number.POSITIVE_INFINITY;
      for (const ent of Object.values(bot.entities)) {
        if (ent === null || ent === undefined || typeof ent !== 'object') continue;
        const rec = ent as Record<string, unknown>;
        const eid = typeof rec['id'] === 'number' && Number.isFinite(rec['id']) ? Math.floor(rec['id']) : null;
        if (eid === null || (selfId !== null && eid === selfId)) continue;
        const ePos = rec['position'] as BlockPos | undefined;
        if (!ePos || !Number.isFinite(ePos.x) || !Number.isFinite(ePos.y) || !Number.isFinite(ePos.z)) continue;
        const eName = normalizeName(typeof rec['name'] === 'string' ? rec['name'] : '').replace(/[\s-]+/g, '_');
        if (wantedSpecies !== '' && eName !== wantedSpecies && !eName.includes(wantedSpecies)) continue;
        const d = distanceTo(selfPos, ePos);
        if (d <= MAX_ENTITY_INTERACT_DISTANCE && d < bestDist) {
          bestDist = d;
          targetEntity = ent;
          targetId = eid;
        }
      }
    }

    if (targetEntity === null || typeof targetEntity !== 'object') {
      return failure('entity_not_found', {
        ...(handleStr !== '' ? { handle: handleStr } : {}),
        ...(wantedSpecies !== '' ? { species: wantedSpecies } : {}),
        detail: `附近没有找到目标生物（${handleStr || wantedSpecies || '未知目标'}）`,
      });
    }

    const tRec = targetEntity as Record<string, unknown>;
    const resolvedId =
      targetId !== null
        ? targetId
        : typeof tRec['id'] === 'number' && Number.isFinite(tRec['id'])
          ? Math.floor(tRec['id'])
          : -1;
    const entityType = typeof tRec['type'] === 'string' ? tRec['type'] : undefined;
    const rawEntityName =
      typeof tRec['name'] === 'string' && tRec['name'].trim() !== ''
        ? tRec['name']
        : typeof tRec['displayName'] === 'string'
          ? tRec['displayName']
          : wantedSpecies;
    const entityName = normalizeName(rawEntityName).replace(/[\s-]+/g, '_');
    const ePos = tRec['position'] as BlockPos | undefined;
    if (!ePos || !Number.isFinite(ePos.x) || !Number.isFinite(ePos.y) || !Number.isFinite(ePos.z)) {
      return failure('entity_not_found', { handle: String(resolvedId), entityName, detail: '目标生物坐标无效' });
    }

    // 硬安全红线：禁止对真人玩家使用实体交互（永不放行）
    const entCat = classifyMcEntity({
      type: entityType ?? '',
      name: entityName,
    });
    if (entityType === 'player' || entCat === 'player') {
      return failure('cannot_interact_player', {
        handle: String(resolvedId),
        entityName,
        detail: '禁止对真人玩家使用生物交互（递物请用 drop_to_player，贴贴请用 snuggle_player）',
      });
    }

    // 距离校验
    if (selfPos !== null) {
      const center: BlockPos = { x: ePos.x, y: ePos.y + 0.5, z: ePos.z };
      const eyeDist = distanceTo({ x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z }, center);
      const minDist = Math.min(distanceTo(selfPos, center), eyeDist);
      if (minDist > MAX_ENTITY_INTERACT_DISTANCE) {
        return failure('entity_too_far', {
          handle: String(resolvedId),
          entityName,
          distance: Number(minDist.toFixed(2)),
          position: jsonPos(ePos),
        });
      }
    }

    // 默认拦截敌对目标与高危物品
    if (entCat === 'hostileMob' && !ignoreDanger) {
      return failure('hostile_target_blocked', {
        handle: String(resolvedId),
        entityName,
        detail: appendIgnoreDangerHint(`目标 ${entityName} 属于敌对生物，默认拦截右键交互`),
      });
    }
    if (rawItemInput !== null && HAZARDOUS_ENTITY_INTERACT_ITEMS.has(rawItemInput) && !ignoreDanger) {
      return failure('hazard_use_requires_opt_in', {
        handle: String(resolvedId),
        entityName,
        itemName: rawItemInput,
        detail: appendIgnoreDangerHint(`使用高危物品 ${rawItemInput} 对 ${entityName} 交互存在风险`),
      });
    }

    // 装备物品或强制空手；对命名牌做铁砧刻字前置校验
    if (rawItemInput !== null && !bareHand) {
      const eqRes = await equipItem(bot)({ itemName: rawItemInput, destination: 'hand' }, ctx);
      if (eqRes.outcome !== 'success') {
        return eqRes;
      }
      syncBotQuickBarSlotToServer(bot);
      const postEqAlive = ctx.checkAlive();
      if (!postEqAlive.ok) return interrupted(postEqAlive.reason ?? 'interrupted');
      if (rawItemInput === 'name_tag') {
        const heldNamed = hasItemCustomName(bot.heldItem);
        const invNamed = hasItemCustomName(bot.itemByName('name_tag'));
        if (!heldNamed && !invNamed) {
          return failure('nametag_not_renamed', {
            handle: String(resolvedId),
            entityName,
            itemName: 'name_tag',
            detail: '这块命名牌还没有在铁砧上刻字！必须先在铁砧消耗 1 级经验把命名牌改名为想要的名字，再拿来对生物右键使用。',
          });
        }
      }
    } else if (bareHand && bot.heldItem !== null) {
      if (typeof bot.unequip === 'function') {
        try {
          await bot.unequip('hand');
        } catch {
          /* 背包满等情况下忽略，交由后续交互兜底 */
        }
        syncBotQuickBarSlotToServer(bot);
      }
      const postUnequipAlive = ctx.checkAlive();
      if (!postUnequipAlive.ok) return interrupted(postUnequipAlive.reason ?? 'interrupted');
    }

    const usedItem = bareHand
      ? 'hand'
      : rawItemInput ?? (bot.heldItem?.name ? normalizeName(bot.heldItem.name) : 'hand');
    const beforeState = readEntityTameSitState(targetEntity, entityName);
    const totalBefore = readTotalInventoryItemCount(bot, usedItem);

    // 取消潜行避免影响命名/喂食/坐立交互，转向目标实体中心
    if (typeof bot.setControlState === 'function') {
      try {
        bot.setControlState('sneak', false);
      } catch {
        /* ignore */
      }
    }
    if (typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(
        bot,
        new Vec3(ePos.x, ePos.y + 0.5, ePos.z),
        ctx,
        1_000,
        { force: false },
      );
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 3_500) : 3_500;
    if (typeof bot.activateEntity === 'function') {
      const actRes = await runWithTimeoutAndAbort(
        () => bot.activateEntity!(targetEntity),
        budgetMs,
        ctx,
      );
      if (!actRes.ok) {
        return actRes.kind === 'interrupted'
          ? interrupted(actRes.reason)
          : actRes.kind === 'timeout'
            ? timedOut('use_item_timeout')
            : failure(actRes.reason);
      }
    } else if (typeof bot.useOn === 'function') {
      try {
        bot.useOn(targetEntity);
      } catch (err) {
        return failure('interact_entity_failed', {
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      return failure('interact_entity_unavailable', {
        detail: '当前环境不支持对生物实体右键交互（缺少 activateEntity / useOn）',
      });
    }

    if (typeof bot.waitForTicks === 'function') {
      try {
        await bot.waitForTicks(3);
      } catch {
        /* ignore */
      }
    } else {
      await waitAbortable(160, ctx.signal);
    }
    const postAlive = ctx.checkAlive();
    if (!postAlive.ok) return interrupted(postAlive.reason ?? 'interrupted');

    const latestEnt = (resolvedId >= 0 ? bot.entityById(resolvedId) : null) ?? targetEntity;
    const afterState = readEntityTameSitState(latestEnt, entityName);
    const totalAfter = readTotalInventoryItemCount(bot, usedItem);
    const itemConsumed = Math.max(0, totalBefore - totalAfter);
    const newlyTamed = !beforeState.tamed && afterState.tamed;
    const sittingChanged = beforeState.sitting !== afterState.sitting;
    const nameChanged =
      afterState.customName !== null && afterState.customName !== beforeState.customName;

    return success({
      handle: String(resolvedId),
      entityName,
      position: jsonPos(ePos),
      usedItem,
      itemConsumed,
      tamedBefore: beforeState.tamed,
      tamedAfter: afterState.tamed,
      newlyTamed,
      sittingBefore: beforeState.sitting,
      sittingAfter: afterState.sitting,
      sittingChanged,
      customNameAfter: afterState.customName,
      nameChanged,
    });
  };
}
