/**
 * 细粒度实时战斗微原语集合（Phase 2）。
 *
 * 为进化型战术脚本提供低延迟、可组合的原子战斗操控能力，全部遵守插件底线：
 *   - 攻击类原语（`meleeAttack` / `shootBow` 的目标瞄准）仅允许明确 `hostileMob`（`classifyMcEntity` + `HOSTILE_MOB_NAMES`）；
 *   - 每 50ms 切片检查 `ctx.checkAlive()` 与 `ctx.signal?.aborted`；
 *   - `finally` 中必清理移动按键（`clearControlStates()`）与物品激活状态（`deactivateItem()`）；
 *   - 零 `as never` 强转，零自动低血量“保姆式”拒打阈值（除非调用方显式传入 `minHp > 0`）。
 */

import {
  HOSTILE_MOB_NAMES,
  classifyMcEntity,
  isProtectedAllyOrPetEntity,
} from '../connection/bot-session.js';
import { appendIgnoreDangerHint } from '../runtime/supervisor.js';
import { lookAtWithTimeoutGuard, runWithTimeoutAndAbort } from '../primitives/timeout-guard.js';
import type { Json, PrimitiveContext, PrimitiveResult } from '../primitives/types.js';
import {
  failure,
  interrupted,
  invalidated,
  outcomeUnknown,
  success,
  timedOut,
  waitAbortable,
} from '../primitives/types.js';
import {
  HAZARDOUS_MOVE_BLOCKS,
  attackHostileEntity,
  defendWithShield,
  type AttackHostileHooks,
  type BlockPos,
  type McBotLike,
} from '../primitives/world.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';

const VALID_CONTROL_KEYS = ['forward', 'back', 'left', 'right', 'sprint', 'jump', 'sneak'] as const;
type ControlKey = (typeof VALID_CONTROL_KEYS)[number];

function asObj(raw: unknown): Record<string, Json> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, Json>)
    : {};
}

function readNum(raw: unknown, key: string): number | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const v = Reflect.get(raw, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function readStr(raw: unknown, key: string): string {
  if (raw === null || raw === undefined || typeof raw !== 'object') return '';
  const v = Reflect.get(raw, key);
  return typeof v === 'string' ? v : '';
}

function parsePosObj(raw: unknown): BlockPos | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const x = readNum(raw, 'x');
  const y = readNum(raw, 'y');
  const z = readNum(raw, 'z');
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

function resolveEntityByHandle(
  bot: McBotLike,
  handle: string,
): { readonly entity: Record<string, unknown>; readonly position: BlockPos | null; readonly name: string } | null {
  const numId = Number(handle);
  const direct = Number.isSafeInteger(numId) ? bot.entityById(numId) : null;
  const raw = direct ?? (bot.entities ? bot.entities[handle] : undefined) ?? null;
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const pos = parsePosObj(Reflect.get(raw, 'position'));
  const name = normalizeMcBlockName(
    readStr(raw, 'name') || readStr(raw, 'displayName'),
  );
  return {
    entity: raw as Record<string, unknown>,
    position: pos,
    name,
  };
}

function clampMs(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}

function clearControlsSafely(bot: McBotLike): void {
  try {
    if (typeof bot.clearControlStates === 'function') {
      bot.clearControlStates();
      return;
    }
    if (typeof bot.setControlState === 'function') {
      for (const k of VALID_CONTROL_KEYS) {
        bot.setControlState(k, false);
      }
    }
  } catch {
    /* ignore */
  }
}

function deactivateItemSafely(bot: McBotLike): void {
  try {
    bot.deactivateItem?.();
  } catch {
    /* ignore */
  }
}

async function sliceSleep(bot: McBotLike, ms: number, signal?: AbortSignal): Promise<void> {
  if (typeof bot.waitForTicks === 'function' && ms >= 45) {
    await bot.waitForTicks(1);
    return;
  }
  await waitAbortable(ms, signal);
}

const HAZARDOUS_FLOOR_BLOCKS: ReadonlySet<string> = new Set([
  'magma_block',
  'campfire',
  'soul_campfire',
  'cactus',
  'sweet_berry_bush',
]);

function isStepWalkable(bot: McBotLike, pos: BlockPos): boolean {
  if (typeof bot.blockAt !== 'function') return true;
  try {
    const feet = bot.blockAt({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) });
    const head = bot.blockAt({ x: Math.floor(pos.x), y: Math.floor(pos.y + 1), z: Math.floor(pos.z) });
    if (feet && HAZARDOUS_MOVE_BLOCKS.has(normalizeMcBlockName(feet.name))) return false;
    if (head && head.boundingBox === 'block') return false;
    let hasSolidFloor = false;
    for (let d = 1; d <= 3; d += 1) {
      const fl = bot.blockAt({ x: Math.floor(pos.x), y: Math.floor(pos.y - d), z: Math.floor(pos.z) });
      if (fl) {
        const nm = normalizeMcBlockName(fl.name);
        if (HAZARDOUS_MOVE_BLOCKS.has(nm) || HAZARDOUS_FLOOR_BLOCKS.has(nm)) return false;
        if (fl.boundingBox === 'block') {
          hasSolidFloor = true;
          break;
        }
      }
    }
    return hasSolidFloor;
  } catch {
    return true;
  }
}

/**
 * 微原语 1：`aimAt({ handle | position, leadMs?, yOffset? })`
 */
export function aimAt(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = asObj(input);
    const handle = readStr(p, 'handle').trim();
    const leadMs = clampMs(p['leadMs'], 0, 0, 1_500);
    const yOffset = typeof p['yOffset'] === 'number' && Number.isFinite(p['yOffset']) ? p['yOffset'] : 1.0;

    let targetPos: BlockPos | null = null;
    if (handle !== '') {
      const ent = resolveEntityByHandle(bot, handle);
      if (ent === null || ent.position === null) {
        const fallback = ctx.resolveEntityPosition?.(handle) ?? null;
        if (fallback === null) {
          return invalidated(`目标 ${handle} 已不在视野内`);
        }
        targetPos = { x: fallback.x, y: fallback.y + yOffset, z: fallback.z };
      } else {
        const vel = parsePosObj(Reflect.get(ent.entity, 'velocity'));
        const leadSec = vel !== null ? leadMs / 1000 : 0;
        targetPos = {
          x: ent.position.x + (vel?.x ?? 0) * leadSec,
          y: ent.position.y + yOffset + (vel?.y ?? 0) * leadSec,
          z: ent.position.z + (vel?.z ?? 0) * leadSec,
        };
      }
    } else {
      const explicitPos = parsePosObj(p['position'] ?? p);
      if (explicitPos !== null) {
        targetPos = { x: explicitPos.x, y: explicitPos.y + (p['position'] ? yOffset : 0), z: explicitPos.z };
      }
    }

    if (targetPos === null) {
      return failure('missing_aim_target');
    }

    if (typeof bot.lookAt === 'function') {
      const res = await lookAtWithTimeoutGuard(bot, targetPos, ctx, Math.min(800, ctx.remainingMs));
      if (res.interruptedReason !== null) return interrupted(res.interruptedReason);
    } else if (typeof bot.look === 'function' && bot.entity?.position) {
      const dx = targetPos.x - bot.entity.position.x;
      const dy = targetPos.y - (bot.entity.position.y + 1.62);
      const dz = targetPos.z - bot.entity.position.z;
      const horiz = Math.hypot(dx, dz);
      const yaw = Math.atan2(-dx, -dz);
      const pitch = Math.atan2(dy, Math.max(1e-6, horiz));
      await bot.look(yaw, pitch, true);
    }

    return success({ aimedAt: { x: targetPos.x, y: targetPos.y, z: targetPos.z } });
  };
}

/**
 * 微原语 2：`moveControl({ forward?, back?, left?, right?, sprint?, jump?, sneak?, durationMs?, lookAtHandle?, lookAtPos? })`
 */
export function moveControl(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = asObj(input);
    const durationMs = clampMs(p['durationMs'], 250, 50, Math.min(1_200, Math.max(50, Math.floor(ctx.remainingMs))));
    const lookHandle = readStr(p, 'lookAtHandle').trim();
    const lookExplicit = parsePosObj(p['lookAtPos']);

    if (typeof bot.setControlState !== 'function') {
      return failure('control_state_unavailable');
    }

    try {
      for (const k of VALID_CONTROL_KEYS) {
        const val = p[k] === true;
        if (val) bot.setControlState(k as ControlKey, true);
      }

      const deadline = Date.now() + durationMs;
      while (Date.now() < deadline) {
        if (ctx.signal?.aborted) return interrupted('interrupted');
        const curAlive = ctx.checkAlive();
        if (!curAlive.ok) return interrupted(curAlive.reason);

        const lookPos =
          lookHandle !== ''
            ? (resolveEntityByHandle(bot, lookHandle)?.position ?? ctx.resolveEntityPosition?.(lookHandle) ?? null)
            : lookExplicit;
        if (lookPos !== null && typeof bot.lookAt === 'function') {
          await lookAtWithTimeoutGuard(
            bot,
            { x: lookPos.x, y: lookPos.y + 1.0, z: lookPos.z },
            ctx,
            180,
          );
        }

        const remain = deadline - Date.now();
        if (remain <= 0) break;
        await sliceSleep(bot, Math.min(50, remain), ctx.signal);
      }
      return success({ durationMs });
    } finally {
      clearControlsSafely(bot);
    }
  };
}

/**
 * 微原语 3：`strafeAround({ handle, direction?: 'left'|'right'|'auto', desiredDistance?, durationMs? })`
 */
export function strafeAround(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = asObj(input);
    const handle = readStr(p, 'handle').trim();
    if (handle === '') return failure('missing_handle');

    const desiredDist = Math.max(1.5, Math.min(14, Number(p['desiredDistance'] ?? 3.5) || 3.5));
    const durationMs = clampMs(p['durationMs'], 350, 80, Math.min(1_200, Math.max(80, Math.floor(ctx.remainingMs))));
    let dir: 'left' | 'right' = p['direction'] === 'right' ? 'right' : 'left';

    const initTarget = resolveEntityByHandle(bot, handle);
    if (initTarget === null || initTarget.position === null) {
      return invalidated(`目标 ${handle} 已不在视野内`);
    }

    if (p['direction'] !== 'left' && p['direction'] !== 'right' && bot.entity?.position) {
      const self = bot.entity.position;
      const dx = initTarget.position.x - self.x;
      const dz = initTarget.position.z - self.z;
      const h = Math.max(1e-6, Math.hypot(dx, dz));
      const leftPos = { x: self.x + (dz / h) * 1.8, y: self.y, z: self.z + (-dx / h) * 1.8 };
      const rightPos = { x: self.x + (-dz / h) * 1.8, y: self.y, z: self.z + (dx / h) * 1.8 };
      const leftOk = isStepWalkable(bot, leftPos);
      const rightOk = isStepWalkable(bot, rightPos);
      if (!leftOk && rightOk) dir = 'right';
      else dir = 'left';
    }

    if (typeof bot.setControlState !== 'function') {
      return failure('control_state_unavailable');
    }

    try {
      const deadline = Date.now() + durationMs;
      while (Date.now() < deadline) {
        if (ctx.signal?.aborted) return interrupted('interrupted');
        const curAlive = ctx.checkAlive();
        if (!curAlive.ok) return interrupted(curAlive.reason);

        const target = resolveEntityByHandle(bot, handle);
        if (target === null || target.position === null) {
          return invalidated(`目标 ${handle} 已不在视野内`);
        }

        if (typeof bot.lookAt === 'function') {
          await lookAtWithTimeoutGuard(
            bot,
            { x: target.position.x, y: target.position.y + 1.0, z: target.position.z },
            ctx,
            180,
          );
        }

        const selfPos = bot.entity?.position;
        const dist =
          selfPos !== undefined && selfPos !== null
            ? Math.hypot(target.position.x - selfPos.x, target.position.z - selfPos.z)
            : desiredDist;

        bot.setControlState('left', dir === 'left');
        bot.setControlState('right', dir === 'right');
        bot.setControlState('forward', dist > desiredDist + 0.6);
        bot.setControlState('back', dist < desiredDist - 0.6);

        const remain = deadline - Date.now();
        if (remain <= 0) break;
        await sliceSleep(bot, Math.min(50, remain), ctx.signal);
      }
      return success({ direction: dir, durationMs });
    } finally {
      clearControlsSafely(bot);
    }
  };
}

/**
 * 微原语 4：`sprintJumpBack({ handle? | awayFrom?, durationMs?, angleOffsetDeg? })`
 */
export function sprintJumpBack(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = asObj(input);
    const handle = readStr(p, 'handle').trim();
    const awayExplicit = parsePosObj(p['awayFrom'] ?? p['position']);
    const threatPos =
      handle !== ''
        ? (resolveEntityByHandle(bot, handle)?.position ?? ctx.resolveEntityPosition?.(handle) ?? awayExplicit)
        : awayExplicit;

    const selfPos = bot.entity?.position;
    if (!selfPos || !threatPos) {
      return failure('missing_threat_position');
    }

    const dx = selfPos.x - threatPos.x;
    const dz = selfPos.z - threatPos.z;
    const horiz = Math.hypot(dx, dz);
    const baseAngle = horiz > 1e-6 ? Math.atan2(dz, dx) : 0;
    const offsetRad = ((Number(p['angleOffsetDeg'] ?? 0) || 0) * Math.PI) / 180;
    const yawCandidates = [baseAngle + offsetRad, baseAngle + Math.PI / 4, baseAngle - Math.PI / 4];

    let chosenDest: BlockPos | null = null;
    for (const ang of yawCandidates) {
      const cand: BlockPos = {
        x: selfPos.x + Math.cos(ang) * 4.5,
        y: selfPos.y,
        z: selfPos.z + Math.sin(ang) * 4.5,
      };
      if (isStepWalkable(bot, cand)) {
        chosenDest = cand;
        break;
      }
    }
    if (chosenDest === null) {
      chosenDest = {
        x: selfPos.x + Math.cos(baseAngle) * 3.5,
        y: selfPos.y,
        z: selfPos.z + Math.sin(baseAngle) * 3.5,
      };
    }

    if (typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(bot, { x: chosenDest.x, y: chosenDest.y + 1.0, z: chosenDest.z }, ctx, 500);
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    if (typeof bot.setControlState !== 'function') {
      return failure('control_state_unavailable');
    }

    const durationMs = clampMs(p['durationMs'], 450, 120, Math.min(1_200, Math.max(120, Math.floor(ctx.remainingMs))));
    try {
      bot.setControlState('forward', true);
      bot.setControlState('sprint', true);
      bot.setControlState('jump', true);

      const deadline = Date.now() + durationMs;
      while (Date.now() < deadline) {
        if (ctx.signal?.aborted) return interrupted('interrupted');
        const curAlive = ctx.checkAlive();
        if (!curAlive.ok) return interrupted(curAlive.reason);
        const remain = deadline - Date.now();
        if (remain <= 0) break;
        await sliceSleep(bot, Math.min(50, remain), ctx.signal);
      }
      return success({
        escapedToward: { x: chosenDest.x, y: chosenDest.y, z: chosenDest.z },
        durationMs,
      });
    } finally {
      clearControlsSafely(bot);
    }
  };
}

/**
 * 微原语 5：`meleeAttack({ handle, waitCooldown?, critJump?, sprintReset?, minHp? })`
 */
export function meleeAttack(
  bot: McBotLike,
  hooks?: AttackHostileHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const baseAttack = attackHostileEntity(bot, hooks);
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = asObj(input);
    const critJump = p['critJump'] === true;
    const waitCooldownMs = clampMs(p['waitCooldownMs'], 0, 0, 1_100);

    if (waitCooldownMs > 0) {
      const deadline = Date.now() + waitCooldownMs;
      while (Date.now() < deadline) {
        if (ctx.signal?.aborted) return interrupted('interrupted');
        const curAlive = ctx.checkAlive();
        if (!curAlive.ok) return interrupted(curAlive.reason);
        await sliceSleep(bot, Math.min(50, deadline - Date.now()), ctx.signal);
      }
    }

    let jumped = false;
    try {
      if (critJump && typeof bot.setControlState === 'function') {
        bot.setControlState('jump', true);
        jumped = true;
        await sliceSleep(bot, 180, ctx.signal);
        const midAlive = ctx.checkAlive();
        if (!midAlive.ok) return interrupted(midAlive.reason);
      }

      const atkArgs: Record<string, Json> = {
        handle: p['handle'] ?? '',
        minHp: typeof p['minHp'] === 'number' ? p['minHp'] : 0,
        sprintKnockback: p['sprintReset'] === true,
      };
      return await baseAttack(atkArgs, ctx);
    } finally {
      if (jumped) {
        clearControlsSafely(bot);
      }
    }
  };
}

/**
 * 微原语 6：`shieldControl({ active: boolean, aimHandle?, aimPosition?, holdMs? })`
 */
export function shieldControl(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const shieldHold = defendWithShield(bot);
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = asObj(input);
    const active = p['active'] !== false;
    if (!active) {
      deactivateItemSafely(bot);
      return success({ active: false });
    }

    const mappedArgs: Record<string, Json> = {
      autoEquip: true,
      holdMs: clampMs(p['holdMs'], 450, 150, 2_000),
      ...(readStr(p, 'aimHandle') !== '' ? { handle: readStr(p, 'aimHandle') } : {}),
      ...(p['aimPosition'] !== undefined ? { aimPosition: p['aimPosition'] } : {}),
    };
    return await shieldHold(mappedArgs, ctx);
  };
}

/**
 * 微原语 7：`shootBow({ handle? | position?, chargeMs?, leadMs? })`
 */
export function shootBow(
  bot: McBotLike,
  hooks?: AttackHostileHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = asObj(input);
    const handle = readStr(p, 'handle').trim();
    const chargeMs = clampMs(p['chargeMs'], 900, 100, 1_500);
    const leadMs = clampMs(p['leadMs'], 200, 0, 1_000);

    // 验证弓/弩与弹药（弩支持烟花火箭，蓄力支持 100..1500ms）
    let activeWeapon = normalizeMcBlockName(bot.heldItem?.name);
    if (activeWeapon !== 'bow' && activeWeapon !== 'crossbow') {
      const bowItem = bot.itemByName('bow') ?? bot.itemByName('crossbow');
      if (bowItem === null || bowItem === undefined) return failure('missing_bow');
      activeWeapon =
        normalizeMcBlockName(readStr(bowItem, 'name')) ||
        (bot.itemByName('bow') !== null ? 'bow' : 'crossbow');
      const eqRes = await runWithTimeoutAndAbort(
        () => bot.equip(bowItem, 'hand'),
        Math.min(2_500, ctx.remainingMs),
        ctx,
      );
      if (!eqRes.ok) {
        if (eqRes.kind === 'interrupted') return interrupted(eqRes.reason);
        if (eqRes.kind === 'timeout') return timedOut('切换弓超时');
        return failure(eqRes.reason);
      }
    }

    const arrowItem =
      bot.itemByName('arrow') ??
      bot.itemByName('spectral_arrow') ??
      bot.itemByName('tipped_arrow') ??
      (activeWeapon === 'crossbow' ? bot.itemByName('firework_rocket') : null);
    if (arrowItem === null) {
      return failure('missing_arrows');
    }

    if (typeof bot.activateItem !== 'function') {
      return failure('activate_item_unavailable');
    }

    if (handle !== '') {
      const target = resolveEntityByHandle(bot, handle);
      if (target === null) return invalidated(`目标 ${handle} 已不在视野内`);
      const targetUsername = Reflect.get(target.entity, 'username');
      if (typeof targetUsername === 'string' && targetUsername.trim() !== '') {
        return failure('forbidden_target_category', { handle, category: 'player' });
      }
      const category = classifyMcEntity({
        name: readStr(target.entity, 'name'),
        type: readStr(target.entity, 'type'),
      });
      if (category === 'player') {
        return failure('forbidden_target_category', { handle, category: 'player' });
      }
      if (hooks?.checkWithinRadius !== undefined && target.position !== null) {
        const rad = hooks.checkWithinRadius(target.position);
        if (!rad.ok) {
          return failure('out_of_autonomy_radius', {
            handle,
            position: { x: target.position.x, y: target.position.y, z: target.position.z },
            ...(rad.detail !== undefined ? { detail: rad.detail } : {}),
          });
        }
      }
      const ignoreDanger = hooks?.ignoreDanger === true;
      const isProtectedAllyOrPet = isProtectedAllyOrPetEntity(target.entity, target.name);
      const allowedHostile = category === 'hostileMob' && HOSTILE_MOB_NAMES.has(target.name);
      const allowedByIgnoreDanger =
        ignoreDanger &&
        target.name !== '' &&
        category !== 'item' &&
        category !== 'object';
      if (!allowedHostile && !allowedByIgnoreDanger) {
        const desc =
          isProtectedAllyOrPet || category === 'knownAlly'
            ? `目标 ${target.name || 'ally'} 属于受保护村民/铁傀儡/驯服宠物`
            : `目标 ${target.name || category || 'unknown'} 非敌对生物`;
        return failure('forbidden_target_category', {
          handle,
          category: category ?? 'unknown',
          ...(target.name !== '' ? { entityName: target.name } : {}),
          ...(category !== 'item' && category !== 'object'
            ? { detail: appendIgnoreDangerHint(`${desc}，默认禁止射击`) }
            : {}),
        });
      }
    } else if (hooks?.checkWithinRadius !== undefined) {
      const aimPos = parsePosObj(p['position']);
      if (aimPos !== null) {
        const rad = hooks.checkWithinRadius(aimPos);
        if (!rad.ok) {
          return failure('out_of_autonomy_radius', {
            position: { x: aimPos.x, y: aimPos.y, z: aimPos.z },
            ...(rad.detail !== undefined ? { detail: rad.detail } : {}),
          });
        }
      }
    }

    const doAim = async (): Promise<string | null> => {
      let pos: BlockPos | null = null;
      if (handle !== '') {
        const ent = resolveEntityByHandle(bot, handle);
        if (ent?.position) {
          const vel = parsePosObj(Reflect.get(ent.entity, 'velocity'));
          const ls = vel ? leadMs / 1000 : 0;
          pos = {
            x: ent.position.x + (vel?.x ?? 0) * ls,
            y: ent.position.y + 1.2 + (vel?.y ?? 0) * ls,
            z: ent.position.z + (vel?.z ?? 0) * ls,
          };
        }
      } else {
        pos = parsePosObj(p['position']);
        if (pos) pos = { x: pos.x, y: pos.y + 1.2, z: pos.z };
      }
      if (pos !== null && typeof bot.lookAt === 'function') {
        const res = await lookAtWithTimeoutGuard(bot, pos, ctx, 400);
        return res.interruptedReason;
      }
      return null;
    };

    const initialAimErr = await doAim();
    if (initialAimErr !== null) return interrupted(initialAimErr);

    let drawn = false;
    try {
      bot.activateItem(false);
      drawn = true;
      const deadline = Date.now() + chargeMs;
      while (Date.now() < deadline) {
        if (ctx.signal?.aborted) return interrupted('interrupted');
        const curAlive = ctx.checkAlive();
        if (!curAlive.ok) return interrupted(curAlive.reason);
        const reaimErr = await doAim();
        if (reaimErr !== null) return interrupted(reaimErr);
        const remain = deadline - Date.now();
        if (remain <= 0) break;
        await sliceSleep(bot, Math.min(50, remain), ctx.signal);
      }
      return success({ fired: true, chargeMs, ...(handle !== '' ? { handle } : {}) });
    } catch (err) {
      return outcomeUnknown(`拉弓射击异常：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (drawn) {
        deactivateItemSafely(bot);
      }
    }
  };
}
