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
import { formatMcReadableName, resolveMcReadableItemId } from '../perception/narrative.js';
import { appendIgnoreDangerHint } from '../runtime/supervisor.js';
import {
  lookAtWithTimeoutGuard,
  runWithTimeoutAndAbort,
  type TimeoutGuardResult,
} from './timeout-guard.js';
import { waitAbortable, type Json, type PrimitiveContext, type PrimitiveResult } from './types.js';
import {
  countMainInventoryEmptySlots,
  distanceTo,
  equipItem,
  findWornEquipmentSlot,
  isBotSuspendedOnLadder,
  isDoorBlockName,
  isFenceGateBlockName,
  isRedstoneOnlyDoorName,
  isWaterSourceBlock,
  parseBlockPos,
  readBlockOpenState,
  readBlockProperties,
  readDoorHalfState,
  readEquipmentSlotItem,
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
    const rawInput = typeof p['itemName'] === 'string' ? p['itemName'].trim() : '';
    const resolvedCn = rawInput !== '' ? resolveMcReadableItemId(rawInput) : null;
    const rawName = normalizeName(resolvedCn ?? rawInput);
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
    const targetPos = p['targetPosition'] !== undefined ? parseBlockPosOrFloat(p['targetPosition']) : null;
    if (before.totalCount <= 0 || before.items.length === 0) {
      const worn = findWornEquipmentSlot(bot, rawName);
      if (worn === null) {
        return failure('item_not_in_inventory', { itemName: rawName, available: 0 });
      }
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

      const wornCount = Math.max(1, Math.floor(worn.item.count ?? 1));
      const actualWornCount = Math.min(requestedCount, wornCount);
      const readTotalWithSlot = (): number => {
        const bagCnt = readMatchingInventory(bot, rawName).totalCount;
        const slotNow = readEquipmentSlotItem(bot, worn.destination);
        const slotCnt =
          slotNow !== null && normalizeName(slotNow.item.name) === rawName
            ? Math.max(0, Math.floor(slotNow.item.count ?? 0))
            : 0;
        return bagCnt + slotCnt;
      };
      const beforeWornTotal = readTotalWithSlot();

      const itemTypeFromReg = bot.registry?.itemsByName?.[rawName]?.id;
      const wornItemType =
        typeof worn.item.type === 'number' && Number.isFinite(worn.item.type)
          ? worn.item.type
          : typeof itemTypeFromReg === 'number' && Number.isFinite(itemTypeFromReg)
            ? itemTypeFromReg
            : null;

      let wornDropRun: TimeoutGuardResult<void>;
      if (actualWornCount >= wornCount && typeof bot.tossStack === 'function') {
        wornDropRun = await runWithTimeoutAndAbort(() => bot.tossStack!(worn.item), timeoutMs, ctx);
      } else if (typeof bot.unequip === 'function' && typeof bot.toss === 'function' && wornItemType !== null) {
        if (countMainInventoryEmptySlots(bot) <= 0) {
          return failure('inventory_full', { itemName: rawName, equippedSlot: worn.destination });
        }
        if (bot.currentWindow !== null && bot.currentWindow !== undefined && typeof bot.closeWindow === 'function') {
          try {
            await Promise.resolve(bot.closeWindow(bot.currentWindow));
          } catch {
            /* ignore */
          }
        }
        const unequipRun = await runWithTimeoutAndAbort(() => bot.unequip!(worn.destination), Math.min(3000, timeoutMs), ctx);
        if (!unequipRun.ok) {
          if (unequipRun.kind === 'interrupted') return interrupted(unequipRun.reason);
          if (unequipRun.kind === 'timeout') return timedOut('drop_timeout');
          return failure(`drop_failed:${unequipRun.reason}`, { itemName: rawName, equippedSlot: worn.destination });
        }
        wornDropRun = await runWithTimeoutAndAbort(
          () => bot.toss!(wornItemType, null, actualWornCount),
          timeoutMs,
          ctx,
        );
      } else {
        return failure('toss_primitive_unavailable');
      }

      if (!wornDropRun.ok) {
        if (wornDropRun.kind === 'interrupted') return interrupted(wornDropRun.reason);
        if (wornDropRun.kind === 'timeout') return timedOut('drop_timeout');
        return failure(`drop_failed:${wornDropRun.reason}`);
      }

      let afterTotal = readTotalWithSlot();
      if (afterTotal === beforeWornTotal && typeof bot.waitForTicks === 'function') {
        const waitDeadline = Date.now() + 300;
        for (let t = 0; t < 3 && afterTotal === beforeWornTotal && Date.now() < waitDeadline; t += 1) {
          const w = await waitTicksGuarded(bot, 1, waitDeadline, ctx);
          if (w.interruptedReason !== null) return interrupted(w.interruptedReason);
          afterTotal = readTotalWithSlot();
          if (w.timedOut) break;
        }
      }

      const verifiedDelta = Math.max(0, beforeWornTotal - afterTotal);
      if (verifiedDelta === 0) {
        return outcomeUnknown('drop_unconfirmed', {
          itemName: rawName,
          requestedCount,
          droppedCount: 0,
          remainingCount: afterTotal,
          verifiedDelta: 0,
          droppedFromSlot: worn.destination,
        });
      }
      return success({
        itemName: rawName,
        requestedCount,
        droppedCount: verifiedDelta,
        remainingCount: afterTotal,
        verifiedDelta,
        droppedFromSlot: worn.destination,
      });
    }

    const actualCount = Math.min(requestedCount, before.totalCount);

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
        return failure('not_night_or_thunderstorm', {
          timeOfDay,
          detail: formatNotNightSleepDetail(timeOfDay, bot.isRaining === true),
        });
      }

      const blockingMonsters = findNearbySleepBlockingMonsters(bot, pos);
      if (blockingMonsters.length > 0) {
        return failure('monsters_nearby', {
          position: jsonPos(pos),
          threat: blockingMonsters[0]!.name,
          blockers: blockingMonsters.map((m) => ({
            name: m.name,
            distance: m.distance,
            dx: m.dx,
            dy: m.dy,
            dz: m.dz,
            position: jsonPos(m.position),
          })),
          detail: formatSleepBlockingMonstersDetail(blockingMonsters),
        });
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
      if (norm === 'monsters_nearby') {
        const blockingMonsters = findNearbySleepBlockingMonsters(bot, pos);
        if (blockingMonsters.length > 0) {
          return failure(norm, {
            position: jsonPos(pos),
            blockName,
            threat: blockingMonsters[0]!.name,
            blockers: blockingMonsters.map((m) => ({
              name: m.name,
              distance: m.distance,
              dx: m.dx,
              dy: m.dy,
              dz: m.dz,
              position: jsonPos(m.position),
            })),
            detail: formatSleepBlockingMonstersDetail(blockingMonsters),
          });
        }
        return failure(norm, {
          position: jsonPos(pos),
          blockName,
          detail:
            '服务端判定床旁有敌对怪物，但客户端当前视野里没找到拦睡敌怪（骷髅马等被动生物不会拦睡，建议检查屋下洞穴/地下空腔或墙外暗处）。',
        });
      }
      if (norm === 'not_night_or_thunderstorm') {
        const timeOfDay =
          typeof bot.time?.timeOfDay === 'number' && Number.isFinite(bot.time.timeOfDay)
            ? bot.time.timeOfDay
            : null;
        return failure(norm, {
          position: jsonPos(pos),
          blockName,
          timeOfDay,
          detail: formatNotNightSleepDetail(timeOfDay, bot.isRaining === true),
        });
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

interface SleepBlockingMonster {
  readonly name: string;
  readonly distance: number;
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
  readonly position: BlockPos;
}

function formatCardinalDirCn(dx: number, dz: number): string {
  const ns = Math.abs(dz) >= 0.75 ? (dz > 0 ? '南' : '北') : '';
  const ew = Math.abs(dx) >= 0.75 ? (dx > 0 ? '东' : '西') : '';
  const dir = `${ew}${ns}`;
  return dir !== '' ? dir : '身旁';
}

function formatNotNightSleepDetail(timeOfDay: number | null, isRaining: boolean): string {
  if (typeof timeOfDay === 'number' && Number.isFinite(timeOfDay)) {
    const tod = ((Math.floor(timeOfDay) % 24_000) + 24_000) % 24_000;
    const sleepStart = isRaining ? 12_010 : 12_541;
    if (tod >= 10_500 && tod < sleepStart) {
      return '现在天还没完全黑，暂未到入睡时段，再稍等一会儿就能躺下了。';
    }
  }
  return '现在还是白天，既不是夜晚也不是雷暴，暂时还睡不了觉。';
}

function findNearbySleepBlockingMonsters(bot: McBotLike, bedPos: BlockPos): SleepBlockingMonster[] {
  const entities = bot.entities;
  if (entities === undefined || entities === null) return [];
  const selfEntityId = (bot.entity as { id?: number } | null | undefined)?.id;
  const found: SleepBlockingMonster[] = [];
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
    const dx = p.x - bedPos.x;
    const dy = p.y - bedPos.y;
    const dz = p.z - bedPos.z;
    if (Math.abs(dx) <= 8 && Math.abs(dz) <= 8 && dy >= -5 && dy <= 4) {
      found.push({
        name: entName || 'monster',
        distance: Number(Math.hypot(dx, dy, dz).toFixed(1)),
        dx: Number(dx.toFixed(1)),
        dy: Number(dy.toFixed(1)),
        dz: Number(dz.toFixed(1)),
        position: { x: Number(p.x.toFixed(1)), y: Number(p.y.toFixed(1)), z: Number(p.z.toFixed(1)) },
      });
    }
  }
  found.sort((a, b) => a.distance - b.distance);
  return found.slice(0, 3);
}

function formatSleepBlockingMonstersDetail(monsters: readonly SleepBlockingMonster[]): string {
  const nearest = monsters[0];
  if (nearest === undefined) {
    return '附近还有敌对怪物在徘徊，现在没法安心入睡（骷髅马等被动生物不会拦睡，建议检查屋下洞穴或墙外暗处）。';
  }
  const mobLabel = formatMcReadableName(nearest.name, 'entity');
  const dir = formatCardinalDirCn(nearest.dx, nearest.dz);
  const vert =
    nearest.dy <= -2
      ? `下方约 ${Math.abs(Math.round(nearest.dy))} 格（可能在屋下洞穴/地下空腔里）`
      : nearest.dy >= 2
        ? `上方约 ${Math.round(nearest.dy)} 格`
        : '同层';
  const extraCount = monsters.length > 1 ? `（视野内共 ${monsters.length} 只拦睡敌怪）` : '';
  return `床${dir}${vert}约 ${nearest.distance} 格处有${mobLabel}在徘徊，没法安心入睡${extraCount}；骷髅马等被动生物不会拦睡。`;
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

const WATER_POUR_BUCKETS: ReadonlySet<string> = new Set([
  'water_bucket',
  'cod_bucket',
  'salmon_bucket',
  'pufferfish_bucket',
  'tropical_fish_bucket',
  'axolotl_bucket',
  'tadpole_bucket',
]);

function readBlockBoolProp(block: McBlockView | null | undefined, key: string): boolean {
  if (!block || typeof block !== 'object') return false;
  const props = readBlockProperties(block);
  if (props !== null && key in props) {
    const v = props[key];
    return v === true || v === 'true';
  }
  const rec = block as unknown as Record<string, unknown>;
  const raw =
    (typeof rec['getProperties'] === 'function'
      ? (rec['getProperties'] as () => unknown)()
      : null) ??
    rec['properties'] ??
    rec['_properties'];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const v = (raw as Record<string, unknown>)[key];
    return v === true || v === 'true';
  }
  return false;
}

function isBucketRayObstructingBlock(blk: McBlockView): boolean {
  const name = normalizeName(blk.name);
  if (
    name === '' ||
    isAirBlockName(name) ||
    name === 'water' ||
    name === 'flowing_water' ||
    name === 'lava' ||
    name === 'flowing_lava'
  ) {
    return false;
  }
  if (
    (name.endsWith('_door') || name.endsWith('_fence_gate') || name.endsWith('_trapdoor')) &&
    readBlockBoolProp(blk, 'open')
  ) {
    return false;
  }
  if (blk.boundingBox === 'block') return true;
  return (
    name.includes('glass') ||
    name === 'iron_bars' ||
    name.endsWith('_fence') ||
    name.endsWith('_wall') ||
    name.endsWith('_door') ||
    name.endsWith('_trapdoor') ||
    name.endsWith('_fence_gate')
  );
}

type BucketRayResult =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly blockerPos: BlockPos; readonly blockerBlock: string };

function traceBucketRayObstruction(
  bot: McBotLike,
  eyePos: BlockPos,
  aimPos: BlockPos,
  targetPos: BlockPos,
): BucketRayResult {
  const dx = aimPos.x - eyePos.x;
  const dy = aimPos.y - eyePos.y;
  const dz = aimPos.z - eyePos.z;
  const len = Math.hypot(dx, dy, dz);
  if (len <= 0.02) return { blocked: false };

  const dirX = dx / len;
  const dirY = dy / len;
  const dirZ = dz / len;
  const maxT = Math.max(0, len - 0.02);

  let vx = Math.floor(eyePos.x);
  let vy = Math.floor(eyePos.y);
  let vz = Math.floor(eyePos.z);

  const stepX = dirX > 0 ? 1 : dirX < 0 ? -1 : 0;
  const stepY = dirY > 0 ? 1 : dirY < 0 ? -1 : 0;
  const stepZ = dirZ > 0 ? 1 : dirZ < 0 ? -1 : 0;

  const tDeltaX = stepX !== 0 ? Math.abs(1 / dirX) : Number.POSITIVE_INFINITY;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dirY) : Number.POSITIVE_INFINITY;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dirZ) : Number.POSITIVE_INFINITY;

  let tMaxX =
    stepX > 0
      ? (vx + 1 - eyePos.x) * tDeltaX
      : stepX < 0
        ? (eyePos.x - vx) * tDeltaX
        : Number.POSITIVE_INFINITY;
  let tMaxY =
    stepY > 0
      ? (vy + 1 - eyePos.y) * tDeltaY
      : stepY < 0
        ? (eyePos.y - vy) * tDeltaY
        : Number.POSITIVE_INFINITY;
  let tMaxZ =
    stepZ > 0
      ? (vz + 1 - eyePos.z) * tDeltaZ
      : stepZ < 0
        ? (eyePos.z - vz) * tDeltaZ
        : Number.POSITIVE_INFINITY;

  for (let i = 0; i < 32; i += 1) {
    let tNext: number;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      tNext = tMaxX;
      vx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      tNext = tMaxY;
      vy += stepY;
      tMaxY += tDeltaY;
    } else {
      tNext = tMaxZ;
      vz += stepZ;
      tMaxZ += tDeltaZ;
    }
    if (tNext > maxT) break;
    if (vx === targetPos.x && vy === targetPos.y && vz === targetPos.z) {
      return { blocked: false };
    }
    const blk = bot.blockAt(toVec3(bot, { x: vx, y: vy, z: vz }));
    if (blk !== null && isBucketRayObstructingBlock(blk)) {
      return {
        blocked: true,
        blockerPos: { x: vx, y: vy, z: vz },
        blockerBlock: normalizeName(blk.name),
      };
    }
  }
  return { blocked: false };
}

function resolveClearBucketAim(
  bot: McBotLike,
  eyePos: BlockPos,
  pos: BlockPos,
  faceVec: BlockPos,
  usedItem: string,
  isLiquidTarget: boolean,
):
  | { readonly ok: true; readonly aim: BlockPos }
  | { readonly ok: false; readonly blockerPos: BlockPos; readonly blockerBlock: string } {
  const candidates: BlockPos[] = [];
  if (usedItem === 'bucket' && isLiquidTarget) {
    candidates.push(
      { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 },
      { x: pos.x + 0.5, y: pos.y + 0.82, z: pos.z + 0.5 },
    );
  } else {
    const base: BlockPos = {
      x: pos.x + 0.5 + faceVec.x * 0.5,
      y: pos.y + 0.5 + faceVec.y * 0.5,
      z: pos.z + 0.5 + faceVec.z * 0.5,
    };
    candidates.push(base);
    if (faceVec.y === 0) {
      candidates.push({ x: base.x, y: pos.y + 0.82, z: base.z });
      const tx = faceVec.z !== 0 ? 0.25 : 0;
      const tz = faceVec.x !== 0 ? 0.25 : 0;
      candidates.push(
        { x: base.x + tx, y: pos.y + 0.82, z: base.z + tz },
        { x: base.x - tx, y: pos.y + 0.82, z: base.z - tz },
        { x: base.x + tx, y: pos.y + 0.5, z: base.z + tz },
        { x: base.x - tx, y: pos.y + 0.5, z: base.z - tz },
      );
    } else {
      const fy = pos.y + (faceVec.y > 0 ? 1 : 0);
      for (const ox of [-0.28, 0.28]) {
        for (const oz of [-0.28, 0.28]) {
          candidates.push({ x: pos.x + 0.5 + ox, y: fy, z: pos.z + 0.5 + oz });
        }
      }
    }
  }

  let primaryBlock: { readonly blockerPos: BlockPos; readonly blockerBlock: string } | null = null;
  for (const aim of candidates) {
    const check = traceBucketRayObstruction(bot, eyePos, aim, pos);
    if (!check.blocked) {
      return { ok: true, aim };
    }
    if (primaryBlock === null) {
      primaryBlock = { blockerPos: check.blockerPos, blockerBlock: check.blockerBlock };
    }
  }
  return {
    ok: false,
    blockerPos: primaryBlock!.blockerPos,
    blockerBlock: primaryBlock!.blockerBlock,
  };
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

    const isCauldronTarget =
      beforeBlock === 'cauldron' ||
      beforeBlock === 'water_cauldron' ||
      beforeBlock === 'lava_cauldron' ||
      beforeBlock === 'powder_snow_cauldron';
    const isComposterTarget = beforeBlock === 'composter';
    const isJukeboxTarget = beforeBlock === 'jukebox';
    const isFenceTarget = beforeBlock.endsWith('_fence') && !beforeBlock.endsWith('_fence_gate');
    const isBucket =
      !isCauldronTarget &&
      (usedItem === 'bucket' ||
        (usedItem.endsWith('_bucket') && usedItem !== 'milk_bucket'));

    let bucketAim: BlockPos | null = null;
    if (isBucket && typeof bot.activateItem === 'function' && selfPos !== undefined) {
      const eyePos: BlockPos = { x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z };
      const aimCheck = resolveClearBucketAim(bot, eyePos, pos, faceVec, usedItem, isLiquidTarget);
      if (!aimCheck.ok) {
        return failure('bucket_line_of_sight_blocked', {
          position: jsonPos(pos),
          faceVector: jsonPos(faceVec),
          blockerPosition: jsonPos(aimCheck.blockerPos),
          blockerBlock: aimCheck.blockerBlock,
        });
      }
      bucketAim = aimCheck.aim;
    }

    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 4_000) : 4_000;
    const heldCountBefore =
      typeof bot.heldItem?.count === 'number' && Number.isFinite(bot.heldItem.count)
        ? bot.heldItem.count
        : 1;
    const holdLadderForUse =
      isBotSuspendedOnLadder(bot) && typeof bot.setControlState === 'function';
    if (holdLadderForUse) {
      try {
        bot.setControlState!('sneak', true);
      } catch {
        /* ignore */
      }
    }
    let destPos: BlockPos;
    try {
      if (typeof bot.lookAt === 'function') {
        const aim: BlockPos =
          bucketAim ??
          (usedItem === 'bucket' && isLiquidTarget
            ? {
                x: pos.x + 0.5,
                y: pos.y + 0.5,
                z: pos.z + 0.5,
              }
            : {
                x: pos.x + 0.5 + faceVec.x * 0.5,
                y: pos.y + 0.5 + faceVec.y * 0.5,
                z: pos.z + 0.5 + faceVec.z * 0.5,
              });
        // 放置方向性方块（木门/楼梯/熔炉等）前必须等待旋转包真正发给服务端（force=false）
        const lookRes = await lookAtWithTimeoutGuard(bot, new Vec3(aim.x, aim.y, aim.z), ctx, 1_000, { force: false });
        if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
      }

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
        usedItem.startsWith('music_disc_') ||
        isCauldronTarget ||
        isComposterTarget ||
        (isJukeboxTarget && (usedItem === 'hand' || usedItem.startsWith('music_disc_'))) ||
        (isFenceTarget && usedItem === 'lead');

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

      destPos = {
        x: pos.x + faceVec.x,
        y: pos.y + faceVec.y,
        z: pos.z + faceVec.z,
      };
    } finally {
      if (holdLadderForUse && !isBotSuspendedOnLadder(bot)) {
        try {
          bot.setControlState!('sneak', false);
        } catch {
          /* ignore */
        }
      }
    }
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

    if (isBucket && usedItem !== 'bucket') {
      const isWaterPour = WATER_POUR_BUCKETS.has(usedItem);
      const isLavaPour = usedItem === 'lava_bucket';
      const isSnowPour = usedItem === 'powder_snow_bucket';
      if (isWaterPour || isLavaPour || isSnowPour) {
        const pourSucceeded = isWaterPour
          ? aboveAfterBlock === 'water' ||
            aboveAfterBlock === 'flowing_water' ||
            readBlockBoolProp(aboveRaw, 'waterlogged') ||
            readBlockBoolProp(afterRaw, 'waterlogged')
          : isLavaPour
            ? aboveAfterBlock === 'lava' || aboveAfterBlock === 'flowing_lava'
            : aboveAfterBlock === 'powder_snow';
        if (!pourSucceeded) {
          return failure('bucket_pour_failed', {
            position: jsonPos(pos),
            destPosition: jsonPos(destPos),
            usedItem,
            aboveAfterBlock,
            heldAfter,
            bucketEmptied: heldAfter === 'bucket',
          });
        }
      }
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
  readonly isBoat: boolean;
  readonly isDriver: boolean;
  readonly driverName: string | null;
  readonly yaw: number | null;
} {
  if (bot === null) {
    return {
      inVehicle: false,
      vehicleId: null,
      vehicleName: null,
      position: null,
      passengerNames: [],
      isBoat: false,
      isDriver: false,
      driverName: null,
      yaw: null,
    };
  }
  const vehicle = Reflect.get(bot as object, 'vehicle');
  if (vehicle === null || vehicle === undefined || typeof vehicle !== 'object') {
    return {
      inVehicle: false,
      vehicleId: null,
      vehicleName: null,
      position: null,
      passengerNames: [],
      isBoat: false,
      isDriver: false,
      driverName: null,
      yaw: null,
    };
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
    return {
      inVehicle: false,
      vehicleId: null,
      vehicleName: null,
      position: null,
      passengerNames: [],
      isBoat: false,
      isDriver: false,
      driverName: null,
      yaw: null,
    };
  }
  // 校验 2：物理上不可能坐在距离自身超过 4.2 格的船里，清理滞留的假在船状态
  if (selfPos !== undefined && vehPos !== null && distanceTo(selfPos, vehPos) > 4.2) {
    clearStaleVehicle();
    return {
      inVehicle: false,
      vehicleId: null,
      vehicleName: null,
      position: null,
      passengerNames: [],
      isBoat: false,
      isDriver: false,
      driverName: null,
      yaw: null,
    };
  }
  const selfId = readVehEntityId(bot.entity);
  const rawSelfUsername = bot.entity ? Reflect.get(bot.entity as object, 'username') : undefined;
  const selfName = typeof rawSelfUsername === 'string' ? rawSelfUsername.trim() : '';
  const livePassengers = readVehPassengers(vehicle).filter((p) => {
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
  });
  const firstPassenger = livePassengers[0] ?? null;
  const isDriver =
    firstPassenger === null ||
    (selfId !== null && firstPassenger.id !== null && firstPassenger.id === selfId) ||
    (selfName !== '' && firstPassenger.name !== '' && firstPassenger.name.toLowerCase() === selfName.toLowerCase());
  const driverName =
    firstPassenger !== null && firstPassenger.name !== ''
      ? firstPassenger.name
      : isDriver && selfName !== ''
        ? selfName
        : null;
  const passengers = livePassengers
    .filter((p) => {
      if (p.id !== null && selfId !== null && p.id === selfId) return false;
      if (selfId === null && selfName !== '' && p.name.toLowerCase() === selfName.toLowerCase()) return false;
      return true;
    })
    .map((p) => p.name)
    .filter((n) => n !== '');
  const vehicleName = readVehEntityName(vehicle) || 'vehicle';
  const rawYaw = Reflect.get(vehicle, 'yaw');
  const yaw = typeof rawYaw === 'number' && Number.isFinite(rawYaw) ? rawYaw : null;
  return {
    inVehicle: true,
    vehicleId: vehId,
    vehicleName,
    position: vehPos,
    passengerNames: passengers,
    isBoat: isBoatItemName(vehicleName),
    isDriver,
    driverName,
    yaw,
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
          isDriver: currentVeh.isDriver,
          ...(currentVeh.driverName !== null ? { driverName: currentVeh.driverName } : {}),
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
          isDriver: nowVeh.isDriver,
          ...(nowVeh.driverName !== null ? { driverName: nowVeh.driverName } : {}),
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

const BOAT_DEG2RAD = Math.PI / 180;
const BOAT_HALF_WIDTH = 0.68;
const BOAT_WATER_PASSTHROUGH_BLOCKS: ReadonlySet<string> = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'bubble_column',
  'kelp',
  'kelp_plant',
  'seagrass',
  'tall_seagrass',
  'lily_pad',
]);
const BOAT_ICE_BLOCKS: ReadonlySet<string> = new Set([
  'ice',
  'packed_ice',
  'blue_ice',
  'frosted_ice',
]);

function boatWrapDegrees(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d <= -180) d += 360;
  return d;
}

function boatToNotchianYawDeg(rad: number): number {
  return boatWrapDegrees(((Math.PI - rad) * 180) / Math.PI);
}

function boatFromNotchianYawRad(deg: number): number {
  const TWO_PI = Math.PI * 2;
  return (((Math.PI - deg * BOAT_DEG2RAD) % TWO_PI) + TWO_PI) % TWO_PI;
}

function readBlockSafeAt(bot: McBotLike, x: number, y: number, z: number): McBlockView | null {
  if (typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(toVec3(bot, { x, y, z }));
  } catch {
    return null;
  }
}

function isBoatWaterBlock(blk: McBlockView | null): boolean {
  if (blk === null) return false;
  const n = normalizeName(blk.name);
  return n === 'water' || n === 'flowing_water' || n === 'bubble_column';
}

function isBoatSolidObstacle(blk: McBlockView | null): boolean {
  if (blk === null) return false;
  const n = normalizeName(blk.name);
  if (n === '' || BOAT_WATER_PASSTHROUGH_BLOCKS.has(n)) return false;
  if (blk.boundingBox === 'empty') return false;
  return true;
}

function hasBoatCollisionAt(bot: McBotLike, x: number, y: number, z: number): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  const minX = Math.floor(x - BOAT_HALF_WIDTH);
  const maxX = Math.floor(x + BOAT_HALF_WIDTH);
  const minZ = Math.floor(z - BOAT_HALF_WIDTH);
  const maxZ = Math.floor(z + BOAT_HALF_WIDTH);
  const minY = Math.floor(y + 0.08);
  const maxY = Math.floor(y + 0.55);
  for (let by = minY; by <= maxY; by += 1) {
    for (let bx = minX; bx <= maxX; bx += 1) {
      for (let bz = minZ; bz <= maxZ; bz += 1) {
        if (isBoatSolidObstacle(readBlockSafeAt(bot, bx, by, bz))) {
          return true;
        }
      }
    }
  }
  return false;
}

function sampleBoatMedium(
  bot: McBotLike,
  x: number,
  y: number,
  z: number,
): { readonly kind: 'water' | 'ice' | 'land'; readonly invFriction: number; readonly targetY: number } {
  if (typeof bot.blockAt !== 'function') {
    return { kind: 'water', invFriction: 0.9, targetY: y };
  }
  const minX = Math.floor(x - BOAT_HALF_WIDTH);
  const maxX = Math.floor(x + BOAT_HALF_WIDTH);
  const minZ = Math.floor(z - BOAT_HALF_WIDTH);
  const maxZ = Math.floor(z + BOAT_HALF_WIDTH);
  const checkYs = [Math.floor(y), Math.floor(y - 0.5)];
  let maxWaterY: number | null = null;
  let foundIce = false;
  let foundGroundTopY: number | null = null;
  for (let bx = minX; bx <= maxX; bx += 1) {
    for (let bz = minZ; bz <= maxZ; bz += 1) {
      for (const cy of checkYs) {
        const blk = readBlockSafeAt(bot, bx, cy, bz);
        if (blk === null) continue;
        if (isBoatWaterBlock(blk)) {
          if (maxWaterY === null || cy > maxWaterY) maxWaterY = cy;
        } else if (BOAT_ICE_BLOCKS.has(normalizeName(blk.name))) {
          foundIce = true;
          const topY = cy + 1;
          if (foundGroundTopY === null || topY > foundGroundTopY) foundGroundTopY = topY;
        } else if (isBoatSolidObstacle(blk)) {
          const topY = cy + 1;
          if (foundGroundTopY === null || topY > foundGroundTopY) foundGroundTopY = topY;
        }
      }
    }
  }
  if (maxWaterY !== null) {
    // Vanilla MC 1.21.1 water surface height (~8/9) minus boat submerged offset
    return { kind: 'water', invFriction: 0.9, targetY: maxWaterY + 0.4274 };
  }
  if (foundIce && foundGroundTopY !== null) {
    return { kind: 'ice', invFriction: 0.98, targetY: foundGroundTopY };
  }
  if (foundGroundTopY !== null) {
    return { kind: 'land', invFriction: 0.45, targetY: foundGroundTopY };
  }
  return { kind: 'land', invFriction: 0.45, targetY: y };
}

function chooseBoatHeadingDeg(
  bot: McBotLike,
  x: number,
  y: number,
  z: number,
  desiredYawDeg: number,
): number {
  if (typeof bot.blockAt !== 'function') return desiredYawDeg;
  const isBlockedAlong = (deg: number): boolean => {
    const rad = deg * BOAT_DEG2RAD;
    const fx = -Math.sin(rad);
    const fz = Math.cos(rad);
    for (const dist of [1.6, 2.6]) {
      if (hasBoatCollisionAt(bot, x + fx * dist, y, z + fz * dist)) {
        return true;
      }
    }
    return false;
  };
  if (!isBlockedAlong(desiredYawDeg)) return desiredYawDeg;
  for (const offset of [25, -25, 50, -50]) {
    const cand = boatWrapDegrees(desiredYawDeg + offset);
    if (!isBlockedAlong(cand)) return cand;
  }
  return desiredYawDeg;
}

function resolveBoatTargetEntityPos(
  bot: McBotLike,
  targetName: string,
  handle: string,
  maxDist = 112,
): BlockPos | null {
  const entities = bot.entities;
  const selfPos = bot.entity?.position;
  if (!entities) return null;
  const selfId = readVehEntityId(bot.entity);
  const within = (pos: BlockPos | null): boolean => {
    if (pos === null) return false;
    if (!selfPos) return true;
    return distanceTo(selfPos, pos) <= maxDist;
  };
  if (handle !== '' && Object.hasOwn(entities, handle)) {
    const ent = entities[handle];
    const eid = readVehEntityId(ent);
    if (eid !== null && eid !== selfId) {
      const pos = readVehEntityPos(ent);
      if (within(pos)) return pos;
    }
  }
  if (targetName !== '') {
    const needle = targetName.trim().toLowerCase();
    for (const ent of Object.values(entities)) {
      if (!ent || typeof ent !== 'object') continue;
      const eid = readVehEntityId(ent);
      if (eid === null || eid === selfId) continue;
      const uname = Reflect.get(ent, 'username');
      const dname = Reflect.get(ent, 'displayName');
      const name = readVehEntityName(ent);
      const match =
        (typeof uname === 'string' && uname.trim().toLowerCase() === needle) ||
        (typeof dname === 'string' && dname.trim().toLowerCase() === needle) ||
        name.toLowerCase() === needle;
      if (match) {
        const pos = readVehEntityPos(ent);
        if (within(pos)) return pos;
      }
    }
  }
  return null;
}

function setEntityPosAndYaw(ent: unknown, x: number, y: number, z: number, yawRad: number): void {
  if (ent === null || ent === undefined || typeof ent !== 'object') return;
  try {
    const pos = Reflect.get(ent, 'position');
    if (pos !== null && pos !== undefined && typeof pos === 'object') {
      const setFn = Reflect.get(pos, 'set');
      if (typeof setFn === 'function') {
        (setFn as (nx: number, ny: number, nz: number) => void).call(pos, x, y, z);
      } else {
        (pos as Record<string, unknown>)['x'] = x;
        (pos as Record<string, unknown>)['y'] = y;
        (pos as Record<string, unknown>)['z'] = z;
      }
    } else {
      (ent as Record<string, unknown>)['position'] = { x, y, z };
    }
    (ent as Record<string, unknown>)['yaw'] = yawRad;
  } catch {
    /* ignore readonly proxy */
  }
}

/**
 * 原语：`steer-boat`——当角色处于小船/木筏主驾位时，按 MC 1.21.1 物理模拟 20Hz 划船运动并发送 `steer_boat` + `vehicle_move`。
 */
export function steerBoat(bot: McBotLike) {
  return async (args: Json, ctx: PrimitiveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason ?? 'interrupted');

    const veh0 = readCurrentVehicleInfo(bot);
    if (!veh0.inVehicle) {
      return failure('not_in_vehicle', { detail: '当前未乘坐小船或载具' });
    }
    if (!veh0.isBoat) {
      return failure('not_in_boat', {
        vehicleName: veh0.vehicleName ?? 'vehicle',
        detail: '当前乘坐的不是小船，无法划船',
      });
    }
    if (!veh0.isDriver) {
      return failure('not_vehicle_driver', {
        vehicleName: veh0.vehicleName ?? 'boat',
        ...(veh0.driverName !== null ? { driverName: veh0.driverName } : {}),
        detail: '当前坐在副驾位，只有主驾位可以掌舵划船',
      });
    }

    const p: Record<string, Json> =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const rawPos = parseBlockPos(p['position'] ?? null);
    const targetName = typeof p['targetName'] === 'string' ? p['targetName'].trim() : '';
    const handle = typeof p['handle'] === 'string' ? p['handle'].trim() : '';
    const rawDir =
      p['direction'] !== null && typeof p['direction'] === 'object' && !Array.isArray(p['direction'])
        ? (p['direction'] as Record<string, Json>)
        : null;
    const dirDx = rawDir && typeof rawDir['dx'] === 'number' && Number.isFinite(rawDir['dx']) ? rawDir['dx'] : 0;
    const dirDz = rawDir && typeof rawDir['dz'] === 'number' && Number.isFinite(rawDir['dz']) ? rawDir['dz'] : 0;
    const hasDirection = Math.hypot(dirDx, dirDz) > 0.01;
    const distance =
      typeof p['distance'] === 'number' && Number.isFinite(p['distance'])
        ? Math.min(12.0, Math.max(1.0, p['distance']))
        : 3.0;
    const reqTimeout =
      typeof p['timeoutMs'] === 'number' && Number.isFinite(p['timeoutMs'])
        ? p['timeoutMs']
        : typeof p['durationMs'] === 'number' && Number.isFinite(p['durationMs'])
          ? p['durationMs']
          : 10_000;
    const timeoutMs = Math.min(30_000, Math.max(300, reqTimeout));
    const continuous = p['continuous'] === true;
    const autoDismountAtShore = p['autoDismountAtShore'] === true;

    const initialPos = veh0.position ?? bot.entity?.position;
    if (!initialPos) return invalidated('self_position_unavailable');

    let x = initialPos.x;
    let y = initialPos.y;
    let z = initialPos.z;
    const startX = x;
    const startZ = z;
    const rawEntityYaw = bot.entity ? Reflect.get(bot.entity as object, 'yaw') : undefined;
    let yawDeg =
      veh0.yaw !== null
        ? boatToNotchianYawDeg(veh0.yaw)
        : typeof rawEntityYaw === 'number' && Number.isFinite(rawEntityYaw)
          ? boatToNotchianYawDeg(rawEntityYaw)
          : 0;
    let vx = 0;
    let vz = 0;
    let deltaRotation = 0;
    let lastLeftPaddle = false;
    let lastRightPaddle = false;
    let ticks = 0;
    let landMs = 0;
    let stallWindowStartMs = Date.now();
    let stallWindowX = x;
    let stallWindowZ = z;
    let goalWindowDist = Number.POSITIVE_INFINITY;
    let goalWindowStartMs = Date.now();
    let lastGoalX = Number.NaN;
    let lastGoalZ = Number.NaN;
    let setbackResets = 0;
    let lastHorizDist = 0;

    const client = bot._client;
    const writePacket = (name: string, payload: Record<string, unknown>): void => {
      if (client && typeof client.write === 'function') {
        try {
          client.write(name, payload);
        } catch {
          /* ignore socket error on disconnect */
        }
      }
    };
    const sendStopPaddles = (): void => {
      writePacket('steer_boat', { leftPaddle: false, rightPaddle: false });
      lastLeftPaddle = false;
      lastRightPaddle = false;
    };

    const onServerVehicleMove = (packet: unknown): void => {
      if (packet === null || packet === undefined || typeof packet !== 'object') return;
      const px = Reflect.get(packet, 'x');
      const py = Reflect.get(packet, 'y');
      const pz = Reflect.get(packet, 'z');
      const pyaw = Reflect.get(packet, 'yaw');
      if (
        typeof px !== 'number' || !Number.isFinite(px) ||
        typeof py !== 'number' || !Number.isFinite(py) ||
        typeof pz !== 'number' || !Number.isFinite(pz)
      ) {
        return;
      }
      x = px;
      y = py;
      z = pz;
      if (typeof pyaw === 'number' && Number.isFinite(pyaw)) {
        yawDeg = boatWrapDegrees(pyaw);
      }
      vx *= 0.2;
      vz *= 0.2;
      deltaRotation *= 0.2;
      if (setbackResets < 3) {
        setbackResets += 1;
        const resetNow = Date.now();
        goalWindowDist = Number.POSITIVE_INFINITY;
        goalWindowStartMs = resetNow;
        stallWindowStartMs = resetNow;
        stallWindowX = x;
        stallWindowZ = z;
      }
    };

    if (client && typeof client.on === 'function') {
      client.on('vehicle_move', onServerVehicleMove);
    }

    const resolveGoalPos = (): BlockPos | null => {
      if (targetName !== '' || handle !== '') {
        const live = resolveBoatTargetEntityPos(bot, targetName, handle);
        if (live !== null) return live;
      }
      if (rawPos !== null) return rawPos;
      return null;
    };

    if (!hasDirection && resolveGoalPos() === null) {
      if (client && typeof client.removeListener === 'function') {
        client.removeListener('vehicle_move', onServerVehicleMove);
      }
      return failure('missing_target', { detail: 'steerBoat 需要提供 position、targetName/handle 或 direction' });
    }

    const startMs = Date.now();
    const deadlineMs = startMs + Math.min(timeoutMs, Math.max(300, ctx.remainingMs));

    try {
      while (Date.now() < deadlineMs) {
        const stepAlive = ctx.checkAlive();
        if (!stepAlive.ok) return interrupted(stepAlive.reason ?? 'interrupted');

        const curVeh = readCurrentVehicleInfo(bot);
        if (!curVeh.inVehicle) {
          return failure('not_in_vehicle', {
            position: jsonPos({ x, y, z }),
            moved: Number(Math.hypot(x - startX, z - startZ).toFixed(2)),
            detail: '划船途中已离开小船',
          });
        }
        if (!curVeh.isDriver) {
          return failure('not_vehicle_driver', {
            vehicleName: curVeh.vehicleName ?? 'boat',
            detail: '已不在小船主驾位，停止划船',
          });
        }

        let desiredYawDeg = yawDeg;
        let horizDist = 999;
        let curGoalPos: BlockPos | null = null;
        if (hasDirection) {
          desiredYawDeg = (-Math.atan2(dirDx, dirDz) * 180) / Math.PI;
          horizDist = 999;
        } else {
          const goalPos = resolveGoalPos();
          if (goalPos === null) {
            sendStopPaddles();
            return failure('target_lost', {
              position: jsonPos({ x, y, z }),
              moved: Number(Math.hypot(x - startX, z - startZ).toFixed(2)),
              detail: '划船目标已丢失',
            });
          }
          curGoalPos = goalPos;
          const dx = goalPos.x - x;
          const dz = goalPos.z - z;
          horizDist = Math.hypot(dx, dz);
          lastHorizDist = horizDist;
          if (horizDist <= distance) {
            sendStopPaddles();
            if (!continuous) {
              return success({
                action: 'steered_boat',
                status: 'arrived',
                position: jsonPos({ x, y, z }),
                moved: Number(Math.hypot(x - startX, z - startZ).toFixed(2)),
                distance: Number(horizDist.toFixed(2)),
              });
            }
            await waitAbortable(50, ctx.signal);
            if (ctx.signal?.aborted || !ctx.checkAlive().ok) return interrupted('interrupted');
            stallWindowStartMs = Date.now();
            stallWindowX = x;
            stallWindowZ = z;
            continue;
          }
          desiredYawDeg = (-Math.atan2(dx, dz) * 180) / Math.PI;
        }

        const steeredYawDeg = chooseBoatHeadingDeg(bot, x, y, z, desiredYawDeg);
        const yawErr = boatWrapDegrees(steeredYawDeg - yawDeg);
        const predictedYawErr = boatWrapDegrees(steeredYawDeg - (yawDeg + deltaRotation * 3.5));
        const inputLeft = predictedYawErr < -5;
        const inputRight = predictedYawErr > 5;
        const speedNow = Math.hypot(vx, vz);
        const inputUp =
          Math.abs(yawErr) < 65 &&
          (hasDirection || !(horizDist < distance + 1.4 && speedNow > 0.22));
        const inputDown = false;

        // Vanilla MC 1.21.1 Boat.controlBoat()
        if (inputLeft) deltaRotation -= 1.0;
        if (inputRight) deltaRotation += 1.0;
        let accel = 0;
        if (inputRight !== inputLeft && !inputUp && !inputDown) accel += 0.005;
        yawDeg = boatWrapDegrees(yawDeg + deltaRotation);
        if (inputUp) accel += 0.04;
        if (inputDown) accel -= 0.005;
        const yawRadNext = yawDeg * BOAT_DEG2RAD;
        vx += Math.sin(-yawRadNext) * accel;
        vz += Math.cos(yawRadNext) * accel;

        const medium = sampleBoatMedium(bot, x, y, z);
        if (medium.kind === 'land') {
          landMs += 50;
        } else {
          landMs = 0;
        }
        vx *= medium.invFriction;
        vz *= medium.invFriction;
        deltaRotation *= medium.invFriction;

        const maxSpeed = medium.kind === 'land' ? 0.1 : 0.42;
        const nextSpeed = Math.hypot(vx, vz);
        if (nextSpeed > maxSpeed && nextSpeed > 0) {
          const scale = maxSpeed / nextSpeed;
          vx *= scale;
          vz *= scale;
        }

        // Axis-separated AABB collision test
        let nextX = x + vx;
        if (hasBoatCollisionAt(bot, nextX, y, z)) {
          nextX = x;
          vx = 0;
        }
        let nextZ = z + vz;
        if (hasBoatCollisionAt(bot, nextX, y, nextZ)) {
          nextZ = z;
          vz = 0;
        }
        const dy = Math.max(-0.12, Math.min(0.12, medium.targetY - y));
        x = nextX;
        y += dy;
        z = nextZ;

        const leftPaddle = (inputRight && !inputLeft) || inputUp;
        const rightPaddle = (inputLeft && !inputRight) || inputUp;
        if (leftPaddle !== lastLeftPaddle || rightPaddle !== lastRightPaddle || ticks % 4 === 0) {
          writePacket('steer_boat', { leftPaddle, rightPaddle });
          lastLeftPaddle = leftPaddle;
          lastRightPaddle = rightPaddle;
        }
        writePacket('vehicle_move', {
          x,
          y,
          z,
          yaw: Math.fround(yawDeg),
          pitch: 0,
        });

        const mcYawRad = boatFromNotchianYawRad(yawDeg);
        const vehicleObj = Reflect.get(bot as object, 'vehicle');
        setEntityPosAndYaw(vehicleObj, x, y, z, mcYawRad);
        setEntityPosAndYaw(bot.entity, x, y + 0.3, z, mcYawRad);

        ticks += 1;

        const now = Date.now();
        const movedInWindow = Math.hypot(x - stallWindowX, z - stallWindowZ);
        if (movedInWindow >= 0.4) {
          stallWindowStartMs = now;
          stallWindowX = x;
          stallWindowZ = z;
        }
        if (!hasDirection && curGoalPos !== null) {
          if (
            Number.isFinite(lastGoalX) &&
            Math.hypot(curGoalPos.x - lastGoalX, curGoalPos.z - lastGoalZ) >= 0.8
          ) {
            goalWindowDist = horizDist;
            goalWindowStartMs = now;
          }
          lastGoalX = curGoalPos.x;
          lastGoalZ = curGoalPos.z;
          if (goalWindowDist === Number.POSITIVE_INFINITY || horizDist <= goalWindowDist - 0.5) {
            goalWindowDist = horizDist;
            goalWindowStartMs = now;
          }
        }
        const stalledMs = now - stallWindowStartMs;
        const noGoalProgressMs = hasDirection ? 0 : now - goalWindowStartMs;
        if (
          (stalledMs >= 2_000 || noGoalProgressMs >= 2_200 || landMs >= 1_500) &&
          (hasDirection || horizDist > distance)
        ) {
          sendStopPaddles();
          const movedTotal = Number(Math.hypot(x - startX, z - startZ).toFixed(2));
          if (autoDismountAtShore) {
            await dismountVehicle(bot)({}, ctx);
            return success({
              action: 'steered_boat',
              status: 'reached_shore_dismounted',
              position: jsonPos({ x, y, z }),
              moved: movedTotal,
              ...(hasDirection ? {} : { remainingDistance: Number(horizDist.toFixed(2)) }),
            });
          }
          return failure('boat_blocked_by_shore', {
            position: jsonPos({ x, y, z }),
            moved: movedTotal,
            ...(hasDirection ? {} : { remainingDistance: Number(horizDist.toFixed(2)) }),
            detail: '小船前方已靠岸或被地形挡住，需要绕行或下船步行',
          });
        }

        await waitAbortable(50, ctx.signal);
        if (ctx.signal?.aborted || !ctx.checkAlive().ok) return interrupted('interrupted');
      }

      sendStopPaddles();
      const moved = Number(Math.hypot(x - startX, z - startZ).toFixed(2));
      if (continuous || moved >= 1.5) {
        return success({
          action: 'steered_boat',
          status: continuous ? 'duration_completed' : 'progress',
          position: jsonPos({ x, y, z }),
          moved,
          ...(hasDirection ? {} : { remainingDistance: Number(lastHorizDist.toFixed(2)) }),
        });
      }
      return failure('boat_steer_timeout', {
        position: jsonPos({ x, y, z }),
        moved,
        ...(hasDirection ? {} : { remainingDistance: Number(lastHorizDist.toFixed(2)) }),
        detail: '划船超时且位移过小',
      });
    } finally {
      if (client) {
        if (typeof client.off === 'function') {
          client.off('vehicle_move', onServerVehicleMove);
        } else if (typeof client.removeListener === 'function') {
          client.removeListener('vehicle_move', onServerVehicleMove);
        }
      }
      if (readCurrentVehicleInfo(bot).inVehicle) {
        sendStopPaddles();
      }
    }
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

function findReachableFishingWater(
  bot: McBotLike,
  selfPos: BlockPos,
  maxRadius: number,
  excludePos?: BlockPos | null,
): BlockPos | null {
  const r = Math.max(2, Math.min(10, Math.floor(maxRadius)));
  const fx = Math.floor(selfPos.x);
  const fy = Math.floor(selfPos.y);
  const fz = Math.floor(selfPos.z);
  let best: { readonly pos: BlockPos; readonly score: number } | null = null;
  for (let dx = -r; dx <= r; dx += 1) {
    for (let dz = -r; dz <= r; dz += 1) {
      const hDist = Math.hypot(dx, dz);
      if (hDist < 1.2 || hDist > r + 0.5) continue;
      const ux = dx / hDist;
      const uz = dz / hDist;
      const eyeBlock = bot.blockAt(
        toVec3(bot, {
          x: Math.floor(selfPos.x + ux),
          y: fy + 1,
          z: Math.floor(selfPos.z + uz),
        }),
      );
      const eyeName = (eyeBlock?.name ?? 'air').trim().toLowerCase().replace(/^minecraft:/, '');
      const sightlineBlocked =
        eyeBlock !== null &&
        eyeBlock.boundingBox !== 'empty' &&
        eyeName !== 'air' &&
        eyeName !== 'cave_air' &&
        eyeName !== 'void_air' &&
        eyeName !== 'water' &&
        eyeName !== 'flowing_water';
      const sightlinePenalty = sightlineBlocked ? 14 : 0;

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
        // 优先开阔河湖水源（支持从高岸/钓亭向下垂钓），避开护栏遮挡视线，重罚 1×1 孤立小水坑与紧贴耕地的灌溉水格
        const isolatedPenalty = waterNeighbors === 0 ? 12 : waterNeighbors === 1 ? 4 : 0;
        const openCenterBonus = waterNeighbors === 4 ? -1.2 : 0;
        const bankDrop = Math.max(0, selfPos.y - pos.y);
        const idealH = bankDrop >= 2 ? 4.8 : 3.8;
        const idealDistPenalty = Math.abs(hDist - idealH) * 1.1;
        const excludePenalty =
          excludePos !== null &&
          excludePos !== undefined &&
          pos.x === excludePos.x &&
          pos.y === excludePos.y &&
          pos.z === excludePos.z
            ? 6
            : 0;
        const score =
          idealDistPenalty -
          waterNeighbors * 1.6 +
          openCenterBonus -
          (isSource ? 1.5 : 0) +
          Math.abs(dy + 1) * 0.35 +
          isolatedPenalty +
          sightlinePenalty +
          excludePenalty +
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
  missAdjustment?: { readonly shortCount: number; readonly longCount: number },
): Vec3 {
  const shortCount = missAdjustment?.shortCount ?? 0;
  const longCount = missAdjustment?.longCount ?? 0;
  const isOvershoot = longCount > shortCount;
  let tx = waterPos.x + 0.5;
  let tz = waterPos.z + 0.5;
  const dx = tx - selfPos.x;
  const dz = tz - selfPos.z;
  const horiz = Math.hypot(dx, dz);
  if (horiz > 0.01 && !isOvershoot) {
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
  const baseLift = hDist * 0.28 + bankDrop * 0.42;
  const lift = isOvershoot
    ? Math.max(-0.5, baseLift - longCount * 1.35)
    : Math.min(5.2, baseLift + Math.max(attempt, shortCount) * 1.15);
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
    let shortMissCount = 0;
    let longMissCount = 0;
    for (let attempt = 0; attempt < MAX_BOBBER_CAST_ATTEMPTS; attempt += 1) {
      const curSelfPos = bot.entity?.position ?? selfPos;
      if (attempt >= 1 && shortMissCount > 0) {
        waterPos = findReachableFishingWater(bot, curSelfPos, searchRadius, waterPos) ?? waterPos;
      }

      const aimTarget = computeFishingAimTarget(bot, curSelfPos, waterPos, attempt, {
        shortCount: shortMissCount,
        longCount: longMissCount,
      });
      const lookRes = await lookAtWithTimeoutGuard(bot, aimTarget, ctx, 1_000, { force: true });
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);

      const attemptRemainingMs = Math.max(500, castDeadline - Date.now());
      const preBobbers = collectNearbyBobberIds(bot, curSelfPos);

      const fishState: {
        kind: 'caught' | 'timeout' | 'aborted' | 'error' | 'missed_water';
        abortReason: string;
        errorDetail: string;
        landedOn: string;
        landedPos: BlockPos | null;
      } = {
        kind: 'caught',
        abortReason: 'interrupted',
        errorDetail: '',
        landedOn: '',
        landedPos: null,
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
            fishState.landedPos = bobber.pos;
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
        if (fishState.landedPos !== null) {
          const bobberDist = Math.hypot(
            fishState.landedPos.x - curSelfPos.x,
            fishState.landedPos.z - curSelfPos.z,
          );
          const aimDist = Math.hypot(aimTarget.x - curSelfPos.x, aimTarget.z - curSelfPos.z);
          if (bobberDist > aimDist + 0.35) {
            longMissCount += 1;
          } else {
            shortMissCount += 1;
          }
        } else {
          shortMissCount += 1;
        }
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

function unwrapItemNameText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const text = readEntityTextComponent(parsed);
        if (text !== null) return text;
      } catch {
        /* treat as literal text */
      }
    }
    return trimmed;
  }
  if (value !== null && value !== undefined && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if ('data' in rec && rec['data'] !== undefined) {
      const fromData = unwrapItemNameText(rec['data']);
      if (fromData !== null) return fromData;
    }
    return readEntityTextComponent(value);
  }
  return null;
}

/**
 * 读取物品经铁砧改名后的自定义名称（兼容 Mineflayer 1.20.5+ `components` / `componentMap` 与旧版 NBT）。
 */
export function readItemCustomName(item: unknown): string | null {
  if (item === null || item === undefined || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  if (rec['customName'] !== undefined && rec['customName'] !== null) {
    const fromCustom = unwrapItemNameText(rec['customName']);
    if (fromCustom !== null) return fromCustom;
  }
  const compMap = rec['componentMap'];
  if (compMap !== null && compMap !== undefined && typeof compMap === 'object') {
    const getter = Reflect.get(compMap, 'get');
    if (typeof getter === 'function') {
      try {
        const got = (getter as (k: string) => unknown).call(compMap, 'custom_name');
        const fromMap = unwrapItemNameText(got);
        if (fromMap !== null) return fromMap;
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
      if (t === 'custom_name' || t === 'minecraft:custom_name') {
        const fromArr = unwrapItemNameText(cRec['data']);
        if (fromArr !== null) return fromArr;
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
            const fromNbt = unwrapItemNameText(nameVal);
            if (fromNbt !== null) return fromNbt;
          }
        }
      }
    }
  }
  return null;
}

/**
 * 判断物品是否带有铁砧改名后的自定义名称（兼容 Mineflayer 1.20.5+ `components` / `componentMap` 与旧版 NBT）。
 */
export function hasItemCustomName(item: unknown): boolean {
  if (readItemCustomName(item) !== null) return true;
  if (item === null || item === undefined || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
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

    // 装备物品或强制空手；对命名牌优先挑选已铁砧刻字的那张，若全为空白则拦截并提示 use_anvil
    if (rawItemInput !== null && !bareHand) {
      if (rawItemInput === 'name_tag') {
        const held = bot.heldItem;
        const heldIsNamedTag =
          held !== null &&
          normalizeName(held.name ?? '') === 'name_tag' &&
          hasItemCustomName(held);
        if (!heldIsNamedTag) {
          const invItems = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : [];
          const namedTag =
            invItems.find(
              (it) =>
                it !== null &&
                it !== undefined &&
                normalizeName(it.name) === 'name_tag' &&
                hasItemCustomName(it),
            ) ?? null;
          if (namedTag === null) {
            const anyTag =
              (held !== null && normalizeName(held.name ?? '') === 'name_tag') ||
              invItems.some((it) => it !== null && it !== undefined && normalizeName(it.name) === 'name_tag');
            if (!anyTag) {
              return failure('item_not_in_inventory', { itemName: 'name_tag' });
            }
            return failure('nametag_not_renamed', {
              handle: String(resolvedId),
              entityName,
              itemName: 'name_tag',
              detail: '这块命名牌还没有在铁砧上刻字！请先调用 use_anvil({ mode: "rename", itemName: "name_tag", newName: "想要的名字" }) 在铁砧消耗 1 级经验改名后再对生物使用。',
            });
          }
          try {
            await bot.equip(namedTag, 'hand');
          } catch (err) {
            return failure('equip_failed', {
              itemName: 'name_tag',
              detail: err instanceof Error ? err.message : String(err),
            });
          }
          syncBotQuickBarSlotToServer(bot);
          const postEqAlive = ctx.checkAlive();
          if (!postEqAlive.ok) return interrupted(postEqAlive.reason ?? 'interrupted');
        }
      } else {
        const eqRes = await equipItem(bot)({ itemName: rawItemInput, destination: 'hand' }, ctx);
        if (eqRes.outcome !== 'success') {
          return eqRes;
        }
        syncBotQuickBarSlotToServer(bot);
        const postEqAlive = ctx.checkAlive();
        if (!postEqAlive.ok) return interrupted(postEqAlive.reason ?? 'interrupted');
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

    const isTraderHint =
      (entityName === 'villager' || entityName === 'wandering_trader') && usedItem === 'hand';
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
      ...(isTraderHint ? { hint: '如需查看或执行村民/流浪商人交易，请使用 trade_villager 行为。' } : {}),
    });
  };
}

// =========================================================================
// 5. 手持物品使用、挂墙展示实体放置、陆地坐骑操控与鞘翅滑翔原语
// =========================================================================

const DRINK_OR_CONSUME_ITEMS: ReadonlySet<string> = new Set([
  'potion',
  'milk_bucket',
  'honey_bottle',
  'ominous_bottle',
]);

const HOLD_CHANNEL_ITEMS: ReadonlySet<string> = new Set([
  'spyglass',
  'goat_horn',
]);

const HANGING_ENTITY_ITEMS: ReadonlySet<string> = new Set([
  'item_frame',
  'glow_item_frame',
  'painting',
  'armor_stand',
]);

function faceVecToName(v: BlockPos): string {
  if (v.y > 0) return 'top';
  if (v.y < 0) return 'bottom';
  if (v.z < 0) return 'north';
  if (v.z > 0) return 'south';
  if (v.x > 0) return 'east';
  if (v.x < 0) return 'west';
  return 'top';
}

function resolveYawFromDelta(dx: number, dz: number): number {
  return Math.atan2(-dx, -dz);
}

/**
 * 原语：`use-held-item`——在空气中右键使用/饮用/投掷/长按手持物品（打开空地图、喝药水/牛奶/蜂蜜瓶、
 * 扔雪球/鸡蛋/末影珍珠/风弹/喷溅药水、放烟花、吹山羊角、用望远镜）。
 */
export function useHeldItem(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const offHand = p['offHand'] === true;
    const rawItem =
      typeof p['itemName'] === 'string' && p['itemName'].trim() !== ''
        ? normalizeName(p['itemName'])
        : null;
    const reqHoldMs =
      typeof p['holdMs'] === 'number' && Number.isFinite(p['holdMs']) && p['holdMs'] > 0
        ? Math.min(8_000, Math.max(50, Math.floor(p['holdMs'])))
        : 0;

    if (rawItem !== null) {
      const dest = offHand ? 'off-hand' : 'hand';
      const eqRes = await equipItem(bot)({ itemName: rawItem, destination: dest }, ctx);
      if (eqRes.outcome !== 'success') return eqRes;
      syncBotQuickBarSlotToServer(bot);
      const postEqAlive = ctx.checkAlive();
      if (!postEqAlive.ok) return interrupted(postEqAlive.reason ?? 'interrupted');
    }

    const activeItem = offHand
      ? (readEquipmentSlotItem(bot, 'off-hand')?.item ?? null)
      : bot.heldItem;
    const itemName = rawItem ?? (activeItem?.name ? normalizeName(activeItem.name) : '');
    if (itemName === '') {
      return failure('no_held_item', { detail: '当前手中没有可使用的物品，请传入 itemName 或先装备物品' });
    }

    const lookTarget = p['lookAt'] !== undefined && p['lookAt'] !== null ? parseBlockPos(p['lookAt'] as Json) : null;
    if (lookTarget !== null && typeof bot.lookAt === 'function') {
      const lRes = await lookAtWithTimeoutGuard(bot, new Vec3(lookTarget.x, lookTarget.y, lookTarget.z), ctx, 1_000, { force: false });
      if (lRes.interruptedReason !== null) return interrupted(lRes.interruptedReason);
    } else if (
      typeof p['yaw'] === 'number' &&
      Number.isFinite(p['yaw']) &&
      typeof p['pitch'] === 'number' &&
      Number.isFinite(p['pitch']) &&
      typeof bot.look === 'function'
    ) {
      await runWithTimeoutAndAbort(() => bot.look!(p['yaw'] as number, p['pitch'] as number, false), 1_000, ctx);
    }

    const countBefore = readTotalInventoryItemCount(bot, itemName);
    const filledMapBefore = itemName === 'map' ? readTotalInventoryItemCount(bot, 'filled_map') : 0;
    const isDrink = DRINK_OR_CONSUME_ITEMS.has(itemName);
    const isHold = HOLD_CHANNEL_ITEMS.has(itemName) || reqHoldMs > 0;
    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 8_000) : 8_000;
    let mode: 'drink' | 'hold' | 'activate' = 'activate';

    try {
      if (isDrink && !offHand && reqHoldMs === 0 && typeof bot.consume === 'function') {
        mode = 'drink';
        const cRes = await runWithTimeoutAndAbort(() => bot.consume!(), budgetMs, ctx);
        if (!cRes.ok) {
          return cRes.kind === 'interrupted'
            ? interrupted(cRes.reason)
            : cRes.kind === 'timeout'
              ? timedOut('consume_timeout')
              : failure(cRes.reason);
        }
      } else if (typeof bot.activateItem === 'function') {
        if (isDrink) {
          mode = 'drink';
          bot.activateItem(offHand);
          await waitAbortable(Math.min(1_700, budgetMs), ctx.signal);
          bot.deactivateItem?.();
        } else if (isHold) {
          mode = 'hold';
          const holdMs = reqHoldMs > 0 ? reqHoldMs : itemName === 'spyglass' ? 600 : 1_200;
          bot.activateItem(offHand);
          await waitAbortable(Math.min(holdMs, budgetMs), ctx.signal);
          bot.deactivateItem?.();
        } else {
          mode = 'activate';
          bot.activateItem(offHand);
          await waitAbortable(Math.min(160, budgetMs), ctx.signal);
          bot.deactivateItem?.();
        }
      } else {
        return failure('activate_item_unavailable', { detail: '当前环境不支持 activateItem' });
      }
    } finally {
      if (typeof bot.deactivateItem === 'function') {
        try {
          bot.deactivateItem();
        } catch {
          /* ignore */
        }
      }
    }

    const postAlive = ctx.checkAlive();
    if (!postAlive.ok) return interrupted(postAlive.reason ?? 'interrupted');

    const countAfter = readTotalInventoryItemCount(bot, itemName);
    const filledMapAfter = itemName === 'map' ? readTotalInventoryItemCount(bot, 'filled_map') : 0;
    const createdFilledMap = itemName === 'map' && filledMapAfter > filledMapBefore;

    return success({
      itemName,
      offHand,
      mode,
      countBefore,
      countAfter,
      consumed: Math.max(0, countBefore - countAfter),
      ...(createdFilledMap ? { createdItem: 'filled_map' } : {}),
    });
  };
}

/**
 * 原语：`place-hanging-entity`——安全放置挂墙展示/装饰实体（item_frame / glow_item_frame / painting / armor_stand）。
 *
 * 关键避坑：mineflayer 4.39.0 的 `bot.placeEntity` 断言只接受 boat/armor_stand/end_crystal/spawn_egg，
 * 对 `item_frame` / `glow_item_frame` / `painting` 会直接报错；而 `bot.placeBlock` 会苦等 blockUpdate 超时。
 * 因此对三类挂墙实体必须走 `bot.activateBlock` + 实体生成/背包消耗校验。
 */
export function placeHangingEntity(
  bot: McBotLike,
  opts?: {
    readonly checkWithinRadius?: (pos: BlockPos) => {
      readonly ok: boolean;
      readonly reason?: string;
      readonly detail?: string;
    };
  },
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const itemName = typeof p['itemName'] === 'string' ? normalizeName(p['itemName']) : '';
    if (!HANGING_ENTITY_ITEMS.has(itemName)) {
      return failure('unsupported_hanging_item', {
        itemName,
        detail: '仅支持 item_frame / glow_item_frame / painting / armor_stand',
      });
    }

    const pos = parseBlockPos((p['position'] ?? p['blockPos'] ?? p) as Json);
    if (pos === null) return failure('invalid_position');
    const intPos: BlockPos = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };

    if (opts?.checkWithinRadius) {
      const rg = opts.checkWithinRadius(intPos);
      if (!rg.ok) return failure(rg.reason ?? 'out_of_autonomy_radius', { detail: rg.detail ?? '超出活动半径' });
    }

    const defaultFace: BlockPos = itemName === 'armor_stand' ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: -1 };
    const faceVec = parseFaceVector(p['face'], p['faceVector']) ?? defaultFace;
    const faceName = faceVecToName(faceVec);
    if (itemName === 'painting' && faceVec.y !== 0) {
      return failure('painting_requires_wall_face', {
        face: faceName,
        detail: '画（painting）只能挂在墙面（north/south/east/west）上，不能放在顶面或底面',
      });
    }

    const selfPos = bot.entity?.position ?? null;
    if (selfPos !== null) {
      const center = { x: intPos.x + 0.5, y: intPos.y + 0.5, z: intPos.z + 0.5 };
      const minDist = Math.min(
        distanceTo(selfPos, center),
        distanceTo({ x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z }, center),
      );
      if (minDist > 4.8) {
        return failure('block_too_far', { position: jsonPos(intPos), distance: Number(minDist.toFixed(2)) });
      }
    }

    const rawTarget = bot.blockAt(toVec3(bot, intPos));
    if (rawTarget === null) return failure('block_not_loaded', { position: jsonPos(intPos) });
    if (normalizeName(rawTarget.name) === 'air' || normalizeName(rawTarget.name) === 'cave_air' || normalizeName(rawTarget.name) === 'void_air') {
      return failure('target_block_is_air', { position: jsonPos(intPos) });
    }

    const eqRes = await equipItem(bot)({ itemName, destination: 'hand' }, ctx);
    if (eqRes.outcome !== 'success') return eqRes;
    syncBotQuickBarSlotToServer(bot);
    const postEqAlive = ctx.checkAlive();
    if (!postEqAlive.ok) return interrupted(postEqAlive.reason ?? 'interrupted');

    if (typeof bot.lookAt === 'function') {
      const aim: BlockPos = {
        x: intPos.x + 0.5 + faceVec.x * 0.5,
        y: intPos.y + 0.5 + faceVec.y * 0.5,
        z: intPos.z + 0.5 + faceVec.z * 0.5,
      };
      const lookRes = await lookAtWithTimeoutGuard(bot, new Vec3(aim.x, aim.y, aim.z), ctx, 1_000, { force: false });
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    const existingIds = new Set<string>(Object.keys(bot.entities ?? {}));
    const countBefore = readTotalInventoryItemCount(bot, itemName);
    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 3_500) : 3_500;

    if (itemName === 'armor_stand' && typeof bot.placeEntity === 'function') {
      const peRes = await runWithTimeoutAndAbort(
        () => bot.placeEntity!(rawTarget, new Vec3(faceVec.x, faceVec.y, faceVec.z)),
        budgetMs,
        ctx,
      );
      if (!peRes.ok) {
        return peRes.kind === 'interrupted'
          ? interrupted(peRes.reason)
          : peRes.kind === 'timeout'
            ? timedOut('place_hanging_timeout')
            : failure(peRes.reason);
      }
    } else if (typeof bot.activateBlock === 'function') {
      const actRes = await runWithTimeoutAndAbort(
        () => bot.activateBlock!(rawTarget, new Vec3(faceVec.x, faceVec.y, faceVec.z)),
        budgetMs,
        ctx,
      );
      if (!actRes.ok) {
        return actRes.kind === 'interrupted'
          ? interrupted(actRes.reason)
          : actRes.kind === 'timeout'
            ? timedOut('place_hanging_timeout')
            : failure(actRes.reason);
      }
    } else {
      return failure('activate_block_unavailable', { detail: '当前环境不支持 activateBlock / placeEntity' });
    }

    // 轮询实体出现或背包消耗
    let spawnedEntityId: number | null = null;
    let spawnedEntityName: string | null = null;
    let consumed = 0;
    const expectedPos: BlockPos = {
      x: intPos.x + faceVec.x + 0.5,
      y: intPos.y + faceVec.y + 0.5,
      z: intPos.z + faceVec.z + 0.5,
    };
    const deadline = Date.now() + 600;
    while (Date.now() < deadline) {
      if (!ctx.checkAlive().ok) return interrupted('interrupted');
      for (const [key, ent] of Object.entries(bot.entities ?? {})) {
        if (existingIds.has(key) || !ent || typeof ent !== 'object') continue;
        const rec = ent as Record<string, unknown>;
        const eName = normalizeName(typeof rec['name'] === 'string' ? rec['name'] : '');
        const ePos = rec['position'] as BlockPos | undefined;
        if (!ePos || !Number.isFinite(ePos.x)) continue;
        if ((eName === itemName || eName.includes(itemName)) && distanceTo(ePos, expectedPos) <= 2.5) {
          spawnedEntityId = typeof rec['id'] === 'number' ? Math.floor(rec['id']) : Number.isInteger(Number(key)) ? Number(key) : null;
          spawnedEntityName = eName;
          break;
        }
      }
      consumed = Math.max(0, countBefore - readTotalInventoryItemCount(bot, itemName));
      if (spawnedEntityId !== null || consumed > 0) break;
      await waitAbortable(60, ctx.signal);
    }

    if (spawnedEntityId === null && consumed === 0) {
      return failure('hanging_entity_not_placed', {
        itemName,
        position: jsonPos(intPos),
        face: faceName,
        detail: `尝试在 (${intPos.x}, ${intPos.y}, ${intPos.z}) ${faceName} 面放置 ${itemName}，未检测到实体生成或物品消耗（目标面可能被占用或不支持挂载）`,
      });
    }

    return success({
      itemName,
      position: jsonPos(intPos),
      face: faceName,
      ...(spawnedEntityId !== null ? { entityId: spawnedEntityId, entityName: spawnedEntityName ?? itemName } : {}),
      consumed,
    });
  };
}

/**
 * 原语：`steer-mount`——操控陆地坐骑（马/驴/骡/骆驼/猪/炽足兽等）转向、前进、疾跑与跳跃。
 */
export function steerMount(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const veh0 = readCurrentVehicleInfo(bot);
    if (!veh0.inVehicle) {
      return failure('not_in_vehicle', { detail: '当前未骑乘坐骑' });
    }
    if (veh0.isBoat) {
      return failure('use_steer_boat', {
        vehicleName: veh0.vehicleName ?? 'boat',
        detail: '当前乘坐的是小船，请使用 steerBoat / mode: "row" 划船',
      });
    }
    if (!veh0.isDriver) {
      return failure('not_vehicle_driver', {
        vehicleName: veh0.vehicleName ?? 'mount',
        detail: '当前不是坐骑主驾位',
      });
    }

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const targetPos = p['position'] !== undefined && p['position'] !== null ? parseBlockPos(p['position'] as Json) : null;
    const targetName = typeof p['targetName'] === 'string' ? p['targetName'].trim().toLowerCase() : '';
    const rawDir =
      p['direction'] !== null && typeof p['direction'] === 'object' && !Array.isArray(p['direction'])
        ? (p['direction'] as Record<string, Json>)
        : null;
    const dirDx = rawDir && typeof rawDir['dx'] === 'number' && Number.isFinite(rawDir['dx']) ? rawDir['dx'] : 0;
    const dirDz = rawDir && typeof rawDir['dz'] === 'number' && Number.isFinite(rawDir['dz']) ? rawDir['dz'] : 0;
    const hasDirection = Math.hypot(dirDx, dirDz) > 0.01;
    const distance =
      typeof p['distance'] === 'number' && Number.isFinite(p['distance'])
        ? Math.min(12.0, Math.max(1.0, p['distance']))
        : 3.0;
    const reqDuration =
      typeof p['durationMs'] === 'number' && Number.isFinite(p['durationMs'])
        ? p['durationMs']
        : 10_000;
    const durationMs = Math.min(30_000, Math.max(300, reqDuration));
    const wantSprint = p['sprint'] === true;
    const explicitJump = p['jump'] === true;

    const startPos = veh0.position ?? bot.entity?.position ?? null;
    if (!startPos) return invalidated('self_position_unavailable');
    const startX = startPos.x;
    const startZ = startPos.z;
    let lastCheckX = startX;
    let lastCheckZ = startZ;
    let lastCheckMs = Date.now();
    let jumpedOnce = false;
    let arrived = false;
    let ticks = 0;

    const deadline = Date.now() + durationMs;
    const clearMountControls = (): void => {
      if (typeof bot.setControlState === 'function') {
        try {
          bot.setControlState('forward', false);
          bot.setControlState('sprint', false);
          bot.setControlState('jump', false);
        } catch {
          /* ignore */
        }
      }
      if (typeof bot.moveVehicle === 'function') {
        try {
          bot.moveVehicle(0, 0);
        } catch {
          /* ignore */
        }
      }
    };

    try {
      while (Date.now() < deadline) {
        const stepAlive = ctx.checkAlive();
        if (!stepAlive.ok) return interrupted(stepAlive.reason ?? 'interrupted');

        const vehNow = readCurrentVehicleInfo(bot);
        if (!vehNow.inVehicle) {
          return failure('dismounted_unexpectedly', {
            vehicleName: veh0.vehicleName ?? 'mount',
            distanceMoved: Number(Math.hypot((bot.entity?.position.x ?? startX) - startX, (bot.entity?.position.z ?? startZ) - startZ).toFixed(2)),
          });
        }
        const curPos = vehNow.position ?? bot.entity?.position ?? startPos;

        let goalDx = dirDx;
        let goalDz = dirDz;
        let hasGoal = false;
        let horizDist = 0;

        if (targetPos !== null) {
          goalDx = targetPos.x + 0.5 - curPos.x;
          goalDz = targetPos.z + 0.5 - curPos.z;
          horizDist = Math.hypot(goalDx, goalDz);
          hasGoal = true;
        } else if (targetName !== '' && bot.entities) {
          for (const ent of Object.values(bot.entities)) {
            if (!ent || typeof ent !== 'object') continue;
            const rec = ent as Record<string, unknown>;
            const nameStr = String(rec['username'] ?? rec['name'] ?? rec['displayName'] ?? '').trim().toLowerCase();
            if (nameStr !== targetName) continue;
            const ePos = rec['position'] as BlockPos | undefined;
            if (!ePos || !Number.isFinite(ePos.x)) continue;
            goalDx = ePos.x - curPos.x;
            goalDz = ePos.z - curPos.z;
            horizDist = Math.hypot(goalDx, goalDz);
            hasGoal = true;
            break;
          }
        }

        if (hasGoal && horizDist <= distance) {
          arrived = true;
          break;
        }
        if (!hasGoal && !hasDirection && !explicitJump) {
          const curYaw = Reflect.get(bot.entity as object, 'yaw');
          const y = typeof curYaw === 'number' && Number.isFinite(curYaw) ? curYaw : 0;
          goalDx = -Math.sin(y);
          goalDz = -Math.cos(y);
        }

        if (Math.hypot(goalDx, goalDz) > 0.01 && typeof bot.look === 'function') {
          const yaw = resolveYawFromDelta(goalDx, goalDz);
          try {
            await bot.look(yaw, 0, true);
          } catch {
            /* ignore */
          }
        }

        if (typeof bot.setControlState === 'function') {
          bot.setControlState('forward', Math.hypot(goalDx, goalDz) > 0.01 || !explicitJump);
          if (wantSprint) bot.setControlState('sprint', true);
        }
        if (typeof bot.moveVehicle === 'function') {
          bot.moveVehicle(0, 1);
        }

        // 显式跳跃或前方一格实心台阶自动起跳
        let shouldJump = explicitJump && !jumpedOnce;
        if (!shouldJump && Math.hypot(goalDx, goalDz) > 0.01) {
          const len = Math.hypot(goalDx, goalDz);
          const fx = Math.floor(curPos.x + (goalDx / len) * 1.1);
          const fy = Math.floor(curPos.y);
          const fz = Math.floor(curPos.z + (goalDz / len) * 1.1);
          const ahead = bot.blockAt(toVec3(bot, { x: fx, y: fy, z: fz }));
          const aheadUp = bot.blockAt(toVec3(bot, { x: fx, y: fy + 1, z: fz }));
          if (ahead && ahead.boundingBox === 'block' && (!aheadUp || aheadUp.boundingBox !== 'block')) {
            shouldJump = true;
          }
        }
        if (shouldJump) {
          jumpedOnce = true;
          if (typeof bot.setControlState === 'function') bot.setControlState('jump', true);
          if (explicitJump && bot._client?.write) {
            const selfId = Reflect.get(bot.entity as object, 'id');
            if (typeof selfId === 'number') {
              bot._client.write('entity_action', { entityId: selfId, actionId: 5, jumpBoost: 100 });
            }
          }
          await waitAbortable(140, ctx.signal);
          if (typeof bot.setControlState === 'function') bot.setControlState('jump', false);
          if (explicitJump && bot._client?.write) {
            const selfId = Reflect.get(bot.entity as object, 'id');
            if (typeof selfId === 'number') {
              bot._client.write('entity_action', { entityId: selfId, actionId: 6, jumpBoost: 0 });
            }
          }
        } else {
          await waitAbortable(100, ctx.signal);
        }
        ticks += 1;

        const nowMs = Date.now();
        if (nowMs - lastCheckMs >= 2_500) {
          const moved = Math.hypot(curPos.x - lastCheckX, curPos.z - lastCheckZ);
          if (moved < 0.15 && !explicitJump) {
            return failure('mount_stalled', {
              vehicleName: veh0.vehicleName ?? 'mount',
              distanceMoved: Number(Math.hypot(curPos.x - startX, curPos.z - startZ).toFixed(2)),
              detail: '坐骑连续 2.5 秒几乎没有移动（可能被地形阻挡或尚未装鞍）',
            });
          }
          lastCheckX = curPos.x;
          lastCheckZ = curPos.z;
          lastCheckMs = nowMs;
        }
      }
    } finally {
      clearMountControls();
    }

    const endPos = readCurrentVehicleInfo(bot).position ?? bot.entity?.position ?? startPos;
    return success({
      vehicleName: veh0.vehicleName ?? 'mount',
      arrived,
      jumped: jumpedOnce,
      ticks,
      distanceMoved: Number(Math.hypot(endPos.x - startX, endPos.z - startZ).toFixed(2)),
      finalPosition: jsonPos(endPos),
    });
  };
}

/**
 * 原语：`elytra-glide`——装备鞘翅起跳滑翔，可选发射烟花火箭推进。
 */
export function elytraGlide(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const targetPos = p['targetPosition'] !== undefined && p['targetPosition'] !== null ? parseBlockPos(p['targetPosition'] as Json) : null;
    const rawDir =
      p['direction'] !== null && typeof p['direction'] === 'object' && !Array.isArray(p['direction'])
        ? (p['direction'] as Record<string, Json>)
        : null;
    const useFirework = p['useFirework'] !== false;
    const maxFireworks =
      typeof p['fireworkCount'] === 'number' && Number.isFinite(p['fireworkCount'])
        ? Math.min(3, Math.max(0, Math.floor(p['fireworkCount'])))
        : 1;
    const reqDuration =
      typeof p['durationMs'] === 'number' && Number.isFinite(p['durationMs'])
        ? p['durationMs']
        : 5_000;
    const durationMs = Math.min(20_000, Math.max(500, reqDuration));

    // 确保胸甲槽穿戴鞘翅
    let torsoItem = readEquipmentSlotItem(bot, 'torso')?.item ?? null;
    if (!torsoItem || normalizeName(torsoItem.name) !== 'elytra') {
      const eqRes = await equipItem(bot)({ itemName: 'elytra', destination: 'torso' }, ctx);
      if (eqRes.outcome !== 'success') {
        return failure('elytra_not_equipped', { detail: '胸甲槽与背包中都没有找到鞘翅（elytra）' });
      }
      torsoItem = readEquipmentSlotItem(bot, 'torso')?.item ?? null;
    }

    if (
      torsoItem &&
      typeof torsoItem.maxDurability === 'number' &&
      torsoItem.maxDurability > 0 &&
      typeof torsoItem.durabilityUsed === 'number' &&
      torsoItem.maxDurability - torsoItem.durabilityUsed <= 1
    ) {
      return failure('elytra_broken', { detail: '鞘翅耐久已耗尽，无法滑翔' });
    }

    const entObj = bot.entity as Record<string, unknown> | null;
    const isEntOnGround = (): boolean => entObj !== null && entObj['onGround'] === true;
    const isEntInWater = (): boolean => entObj !== null && entObj['isInWater'] === true;
    if (isEntInWater()) {
      return failure('cannot_elytra_in_water', { detail: '水中无法展开鞘翅滑翔' });
    }

    const startPos = bot.entity?.position ?? { x: 0, y: 0, z: 0 };
    const startX = startPos.x;
    const startZ = startPos.z;

    // 地面起跳进入离地状态
    if (isEntOnGround()) {
      if (typeof bot.setControlState === 'function') bot.setControlState('jump', true);
      const jumpDeadline = Date.now() + 400;
      while (Date.now() < jumpDeadline) {
        if (!ctx.checkAlive().ok) {
          bot.setControlState?.('jump', false);
          return interrupted('interrupted');
        }
        if (!isEntOnGround()) break;
        await waitAbortable(40, ctx.signal);
      }
      if (typeof bot.setControlState === 'function') bot.setControlState('jump', false);
      if (isEntOnGround()) {
        return failure('elytra_takeoff_failed', { detail: '起跳未能离地（可能头顶被挡），无法展开鞘翅' });
      }
    }

    // 展开鞘翅
    if (typeof bot.elytraFly === 'function') {
      const flyRes = await runWithTimeoutAndAbort(() => bot.elytraFly!(), 1_500, ctx);
      if (!flyRes.ok) {
        return failure(flyRes.reason || 'elytra_fly_failed');
      }
    } else if (bot._client && typeof bot._client.write === 'function') {
      const selfId = entObj ? entObj['id'] : undefined;
      if (typeof selfId === 'number') {
        bot._client.write('entity_action', { entityId: selfId, actionId: 8, jumpBoost: 0 });
      }
    } else {
      return failure('elytra_unavailable', { detail: '当前环境不支持鞘翅滑翔' });
    }

    let aimYaw = typeof p['yaw'] === 'number' && Number.isFinite(p['yaw']) ? p['yaw'] : (typeof entObj?.['yaw'] === 'number' ? entObj['yaw'] : 0);
    if (targetPos !== null) {
      aimYaw = resolveYawFromDelta(targetPos.x + 0.5 - startPos.x, targetPos.z + 0.5 - startPos.z);
    } else if (rawDir && typeof rawDir['dx'] === 'number' && typeof rawDir['dz'] === 'number' && Math.hypot(rawDir['dx'], rawDir['dz']) > 0.01) {
      aimYaw = resolveYawFromDelta(rawDir['dx'], rawDir['dz']);
    }
    const basePitch =
      typeof p['pitch'] === 'number' && Number.isFinite(p['pitch'])
        ? p['pitch']
        : useFirework && maxFireworks > 0
          ? 0.2
          : -0.1;

    if (typeof bot.look === 'function') {
      try {
        await bot.look(aimYaw, basePitch, false);
      } catch {
        /* ignore */
      }
    }

    let fireworksUsed = 0;
    let lastFireworkMs = 0;
    let landed = false;
    const deadline = Date.now() + durationMs;

    try {
      while (Date.now() < deadline) {
        const stepAlive = ctx.checkAlive();
        if (!stepAlive.ok) return interrupted(stepAlive.reason ?? 'interrupted');

        const nowMs = Date.now();
        if (
          useFirework &&
          fireworksUsed < maxFireworks &&
          (fireworksUsed === 0 || nowMs - lastFireworkMs >= 1_800) &&
          readTotalInventoryItemCount(bot, 'firework_rocket') > 0
        ) {
          const eqFw = await equipItem(bot)({ itemName: 'firework_rocket', destination: 'hand' }, ctx);
          if (eqFw.outcome === 'success' && typeof bot.activateItem === 'function') {
            syncBotQuickBarSlotToServer(bot);
            bot.activateItem(false);
            bot.deactivateItem?.();
            fireworksUsed += 1;
            lastFireworkMs = nowMs;
          }
        }

        if (entObj && entObj['onGround'] === true) {
          landed = true;
          break;
        }
        const curPos = bot.entity?.position ?? startPos;
        if (targetPos !== null && Math.hypot(targetPos.x + 0.5 - curPos.x, targetPos.z + 0.5 - curPos.z) <= 4.0) {
          break;
        }
        await waitAbortable(150, ctx.signal);
      }
    } finally {
      if (typeof bot.deactivateItem === 'function') {
        try {
          bot.deactivateItem();
        } catch {
          /* ignore */
        }
      }
    }

    const finalPos = bot.entity?.position ?? startPos;
    return success({
      status: landed ? 'landed' : 'glided',
      fireworksUsed,
      distanceMoved: Number(Math.hypot(finalPos.x - startX, finalPos.z - startZ).toFixed(2)),
      finalPosition: jsonPos(finalPos),
    });
  };
}
