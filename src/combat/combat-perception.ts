/**
 * 敌我动作与空间位置实时感知模块（`CombatPerceptionTracker` + `buildCombatSnapshot`）。
 *
 * 为自主战斗与遇怪战术提供丰富且确定性的局部世界模型：
 *   - 敌方速度、趋近速度（`closingSpeed`）、朝向角与视线遮挡（`facingSelfDot` / `hasLineOfSight`）
 *   - 敌方动作事件与蓄力态：拉弓（`isDrawingBow` / `handActiveMs`）、苦力怕引信计时（`isIgnited` / `fuseElapsedMs`）、
 *     最近挥臂与受击时间戳（`lastSwingMsAgo` / `lastHurtMsAgo`）
 *   - 飞弹轨迹预测与横移闪避方向（`etaMs` / `lateralDodgeDir`）
 *   - 地形可通行性与撤离扇面评分（`flankBearings` / `openEscapeBearings` / `nearestCover`）
 */

import {
  CONDITIONAL_HOSTILE_MOB_NAMES,
  classifyMcEntity,
  type BotEntityLike,
  type BotLike,
} from '../connection/bot-session.js';
import { HAZARDOUS_MOVE_BLOCKS, isCreeperIgnited } from '../primitives/world.js';
import {
  classifyWeaponTier,
  isBossThreatName,
  isRangedHostile,
  scoreEquippedArmor,
} from '../primitives/combat-readiness.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';
import type {
  CombatEnemyView,
  CombatMicroEvent,
  CombatSelfView,
  CombatSnapshot,
  CombatTerrainView,
  CountTier,
  CoverSpot,
  EnemyRole,
  EscapeBearing,
  IncomingProjectileView,
  Vec3Plain,
  WeaponTierCategory,
} from './types.js';

const PROJECTILE_NAMES: ReadonlySet<string> = new Set([
  'arrow',
  'spectral_arrow',
  'fireball',
  'small_fireball',
  'trident',
  'shulker_bullet',
  'snowball',
  'llama_spit',
  'wind_charge',
  'breeze_wind_charge',
  'potion',
  'wither_skull',
]);

const AERIAL_HOSTILES: ReadonlySet<string> = new Set([
  'phantom',
  'ghast',
  'blaze',
  'vex',
  'breeze',
  'wither',
  'ender_dragon',
]);

const CREEPER_FUSE_DURATION_MS = 1_500;
const EPS = 1e-6;
const MAX_EVENTS_RING = 8;

function readProp(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return undefined;
  return Reflect.get(obj, key);
}

function readNum(obj: unknown, key: string): number | null {
  const v = readProp(obj, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function readBool(obj: unknown, key: string): boolean | null {
  const v = readProp(obj, key);
  return typeof v === 'boolean' ? v : null;
}

function readPos(obj: unknown): Vec3Plain | null {
  if (obj === null || obj === undefined || typeof obj !== 'object') return null;
  const x = readNum(obj, 'x');
  const y = readNum(obj, 'y');
  const z = readNum(obj, 'z');
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

function readMetadataSlot(ent: unknown, index: number): unknown {
  const meta = readProp(ent, 'metadata');
  if (meta === null || meta === undefined || typeof meta !== 'object') return undefined;
  if (Array.isArray(meta)) return meta[index];
  return Reflect.get(meta, String(index)) ?? Reflect.get(meta, index);
}

function isEntityHandActive(ent: unknown): boolean {
  const explicit = readBool(ent, 'isDrawingBow') ?? readBool(ent, 'handActive');
  if (explicit !== null) return explicit;
  // LivingEntity metadata[8]: bit 0x01 = hand active (拉弓/格挡/进食)
  const flags = readMetadataSlot(ent, 8);
  if (typeof flags === 'number' && Number.isFinite(flags)) {
    return (flags & 0x01) !== 0;
  }
  return false;
}

function safeBlockAt(bot: BotLike, x: number, y: number, z: number): { readonly name: string; readonly boundingBox?: string } | null {
  try {
    const fn = readProp(bot, 'blockAt');
    if (typeof fn !== 'function') return null;
    const raw = (fn as (pos: { x: number; y: number; z: number }) => unknown).call(bot, {
      x: Math.floor(x),
      y: Math.floor(y),
      z: Math.floor(z),
    });
    if (raw === null || raw === undefined || typeof raw !== 'object') return null;
    const name = normalizeMcBlockName(typeof readProp(raw, 'name') === 'string' ? (readProp(raw, 'name') as string) : '');
    const bbRaw = readProp(raw, 'boundingBox');
    return {
      name,
      ...(typeof bbRaw === 'string' ? { boundingBox: bbRaw } : {}),
    };
  } catch {
    return null;
  }
}

const NON_SOLID_PASSABLE: ReadonlySet<string> = new Set([
  '',
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'short_grass',
  'grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'vine',
  'snow',
]);

function isOpaqueSolid(block: { readonly name: string; readonly boundingBox?: string } | null): boolean {
  if (block === null) return false;
  if (block.boundingBox === 'block') return true;
  if (block.boundingBox === 'empty') return false;
  return !NON_SOLID_PASSABLE.has(block.name);
}

function computeLineOfSight(bot: BotLike, from: Vec3Plain, to: Vec3Plain): boolean {
  const fn = readProp(bot, 'blockAt');
  if (typeof fn !== 'function') return true;
  const ax = from.x;
  const ay = from.y + 1.5;
  const az = from.z;
  const bx = to.x;
  const by = to.y + 1.4;
  const bz = to.z;
  const dist = Math.hypot(bx - ax, by - ay, bz - az);
  if (dist <= 1.2) return true;
  const steps = Math.min(28, Math.max(2, Math.ceil(dist * 2)));
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const sx = ax + (bx - ax) * t;
    const sy = ay + (by - ay) * t;
    const sz = az + (bz - az) * t;
    const blk = safeBlockAt(bot, sx, sy, sz);
    if (isOpaqueSolid(blk)) return false;
  }
  return true;
}

function classifyEnemyRole(name: string): EnemyRole {
  if (name === 'creeper') return 'explosive';
  if (isBossThreatName(name)) return 'boss';
  if (isRangedHostile(name)) return 'ranged';
  if (AERIAL_HOSTILES.has(name)) return 'aerial';
  if (name !== '') return 'melee';
  return 'other';
}

function normalizeSignedAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function resolveSelfWeapons(bot: BotLike, heldItem: string | null): {
  readonly hasBow: boolean;
  readonly arrowCount: number;
  readonly weaponTier: WeaponTierCategory;
  readonly hasShield: boolean;
  readonly armorScore: number;
} {
  const invFn = readProp(bot.inventory, 'items');
  const rawItems = typeof invFn === 'function' ? (invFn.call(bot.inventory) as unknown[]) : [];
  const items: { name: string; count: number }[] = [];
  let arrowCount = 0;
  let hasBow = heldItem === 'bow' || heldItem === 'crossbow';
  let hasShield = false;
  const armorNames: string[] = [];

  if (Array.isArray(rawItems)) {
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue;
      const nm = normalizeMcBlockName(typeof readProp(raw, 'name') === 'string' ? (readProp(raw, 'name') as string) : '');
      const cnt = readNum(raw, 'count') ?? 1;
      if (nm === '' || cnt <= 0) continue;
      items.push({ name: nm, count: cnt });
      if (nm === 'bow' || nm === 'crossbow') hasBow = true;
      if (nm === 'arrow' || nm === 'spectral_arrow' || nm === 'tipped_arrow') arrowCount += cnt;
      if (nm === 'shield') hasShield = true;
    }
  }

  const slots = bot.inventory?.slots;
  const offhandRaw = Array.isArray(slots) ? slots[45] : undefined;
  const offhandName = normalizeMcBlockName(typeof readProp(offhandRaw, 'name') === 'string' ? (readProp(offhandRaw, 'name') as string) : '');
  if (offhandName === 'shield') hasShield = true;

  if (Array.isArray(slots)) {
    for (const sIdx of [5, 6, 7, 8]) {
      const slotItem = slots[sIdx];
      const nm = normalizeMcBlockName(typeof readProp(slotItem, 'name') === 'string' ? (readProp(slotItem, 'name') as string) : '');
      if (nm !== '') armorNames.push(nm);
    }
  }

  const armorScore = scoreEquippedArmor(armorNames);
  if (heldItem && classifyWeaponTier(heldItem).tier >= 1) {
    return { hasBow, arrowCount, weaponTier: 'melee', hasShield, armorScore };
  }
  const hasAnyMelee = items.some((it) => classifyWeaponTier(it.name).tier >= 1);
  if (hasAnyMelee) {
    return { hasBow, arrowCount, weaponTier: 'melee', hasShield, armorScore };
  }
  if (hasBow && arrowCount > 0) {
    return { hasBow, arrowCount, weaponTier: 'ranged', hasShield, armorScore };
  }
  return { hasBow, arrowCount, weaponTier: 'unarmed', hasShield, armorScore };
}

function inspectEscapeBearings(
  bot: BotLike,
  selfPos: Vec3Plain,
  enemies: readonly CombatEnemyView[],
): {
  readonly isEnclosed: boolean;
  readonly overheadClearance: number;
  readonly flankBearings: CombatTerrainView['flankBearings'];
  readonly openEscapeBearings: readonly EscapeBearing[];
  readonly nearestCover: CoverSpot | null;
} {
  const hasBlockAt = typeof readProp(bot, 'blockAt') === 'function';

  // Overhead clearance 0..4 blocks
  let overheadClearance = 4;
  if (hasBlockAt) {
    for (let dy = 2; dy <= 5; dy += 1) {
      if (isOpaqueSolid(safeBlockAt(bot, selfPos.x, selfPos.y + dy, selfPos.z))) {
        overheadClearance = dy - 2;
        break;
      }
    }
  }

  const primaryEnemy = enemies[0] ?? null;
  let wallBlockedCount = 0;
  const bearings: EscapeBearing[] = [];

  for (let idx = 0; idx < 8; idx += 1) {
    const angleRad = (idx * Math.PI) / 4;
    const angleDeg = Math.round((angleRad * 180) / Math.PI);
    const dirX = Math.cos(angleRad);
    const dirZ = Math.sin(angleRad);
    let passable2 = true;
    let hasHazard = false;
    let dropDepth = 0;

    if (hasBlockAt) {
      // Check immediate step walls
      const f1 = safeBlockAt(bot, selfPos.x + dirX * 1.2, selfPos.y, selfPos.z + dirZ * 1.2);
      const h1 = safeBlockAt(bot, selfPos.x + dirX * 1.2, selfPos.y + 1, selfPos.z + dirZ * 1.2);
      if (isOpaqueSolid(h1) || isOpaqueSolid(f1)) {
        // Could step up 1 block if f1 solid and h1 air & above h1 air
        const upHead = safeBlockAt(bot, selfPos.x + dirX * 1.2, selfPos.y + 2, selfPos.z + dirZ * 1.2);
        if (isOpaqueSolid(f1) && !isOpaqueSolid(h1) && !isOpaqueSolid(upHead)) {
          // 1-block step-up ok
        } else {
          passable2 = false;
          wallBlockedCount += 1;
        }
      }

      if (passable2) {
        // Check drop depth & hazard at ~2.5m probe
        const px = selfPos.x + dirX * 2.5;
        const pz = selfPos.z + dirZ * 2.5;
        const bodyFeet = safeBlockAt(bot, px, selfPos.y, pz);
        if (bodyFeet && HAZARDOUS_MOVE_BLOCKS.has(bodyFeet.name)) hasHazard = true;
        let foundFloor = false;
        for (let d = 1; d <= 5; d += 1) {
          const fl = safeBlockAt(bot, px, selfPos.y - d, pz);
          if (fl && HAZARDOUS_MOVE_BLOCKS.has(fl.name)) {
            hasHazard = true;
          }
          if (isOpaqueSolid(fl)) {
            dropDepth = d - 1;
            foundFloor = true;
            break;
          }
        }
        if (!foundFloor) dropDepth = 6;
      }
    }

    const probeDist = passable2 ? 4.0 : 1.0;
    const targetPos: Vec3Plain = {
      x: Number((selfPos.x + dirX * probeDist).toFixed(2)),
      y: Number(selfPos.y.toFixed(2)),
      z: Number((selfPos.z + dirZ * probeDist).toFixed(2)),
    };

    // Score: open passability, away from nearest/all enemies, penalize drop/hazard
    let enemyAwayBonus = 0;
    for (const enemy of enemies.slice(0, 4)) {
      const curD = Math.hypot(enemy.position.x - selfPos.x, enemy.position.z - selfPos.z);
      const nextD = Math.hypot(enemy.position.x - targetPos.x, enemy.position.z - targetPos.z);
      enemyAwayBonus += nextD - curD;
    }

    let score = (passable2 ? 40 : -80) + enemyAwayBonus * 12;
    if (hasHazard) score -= 90;
    if (dropDepth >= 4) score -= 55;
    else score -= dropDepth * 4;

    if (passable2 && !hasHazard && dropDepth <= 3) {
      bearings.push({
        angleRad: Number(angleRad.toFixed(3)),
        angleDeg,
        dirX: Number(dirX.toFixed(3)),
        dirZ: Number(dirZ.toFixed(3)),
        targetPos,
        score: Number(score.toFixed(2)),
        dropDepth,
        hasHazard,
      });
    }
  }

  bearings.sort((a, b) => b.score - a.score);

  // Left/right flank positions relative to primary enemy
  let flankBearings: CombatTerrainView['flankBearings'] = {
    leftClear: false,
    rightClear: false,
    leftPos: null,
    rightPos: null,
  };
  if (primaryEnemy !== null) {
    const dx = primaryEnemy.position.x - selfPos.x;
    const dz = primaryEnemy.position.z - selfPos.z;
    const h = Math.hypot(dx, dz);
    if (h > EPS) {
      const fx = dx / h;
      const fz = dz / h;
      // Right = (-fz, fx), Left = (fz, -fx) in XZ
      const candPos = (sx: number, sz: number): Vec3Plain => ({
        x: Number((selfPos.x + sx * 2.5).toFixed(2)),
        y: Number(selfPos.y.toFixed(2)),
        z: Number((selfPos.z + sz * 2.5).toFixed(2)),
      });
      const checkClear = (pos: Vec3Plain): boolean => {
        if (!hasBlockAt) return true;
        const head = safeBlockAt(bot, pos.x, pos.y + 1, pos.z);
        const floor = safeBlockAt(bot, pos.x, pos.y - 1, pos.z);
        const feet = safeBlockAt(bot, pos.x, pos.y, pos.z);
        if (isOpaqueSolid(head)) return false;
        if (feet && HAZARDOUS_MOVE_BLOCKS.has(feet.name)) return false;
        if (floor && HAZARDOUS_MOVE_BLOCKS.has(floor.name)) return false;
        return isOpaqueSolid(floor) || isOpaqueSolid(safeBlockAt(bot, pos.x, pos.y - 2, pos.z));
      };
      const leftPos = candPos(fz, -fx);
      const rightPos = candPos(-fz, fx);
      const leftClear = checkClear(leftPos);
      const rightClear = checkClear(rightPos);
      flankBearings = {
        leftClear,
        rightClear,
        leftPos: leftClear ? leftPos : null,
        rightPos: rightClear ? rightPos : null,
      };
    }
  }

  // Nearest 2-block-tall solid cover breaking LoS to primary ranged threat
  let nearestCover: CoverSpot | null = null;
  const rangedThreat = enemies.find((e) => e.role === 'ranged' && e.hasLineOfSight);
  if (rangedThreat !== undefined && hasBlockAt) {
    const tPos = rangedThreat.position;
    let bestCoverDist = Infinity;
    for (let ox = -5; ox <= 5; ox += 1) {
      for (let oz = -5; oz <= 5; oz += 1) {
        if (ox === 0 && oz === 0) continue;
        const bx = Math.floor(selfPos.x) + ox + 0.5;
        const bz = Math.floor(selfPos.z) + oz + 0.5;
        const bLower = safeBlockAt(bot, bx, selfPos.y, bz);
        const bUpper = safeBlockAt(bot, bx, selfPos.y + 1, bz);
        if (!isOpaqueSolid(bLower) || !isOpaqueSolid(bUpper)) continue;
        const dirFromThreatX = bx - tPos.x;
        const dirFromThreatZ = bz - tPos.z;
        const th = Math.hypot(dirFromThreatX, dirFromThreatZ);
        if (th < 1.5) continue;
        const standX = bx + (dirFromThreatX / th) * 1.1;
        const standZ = bz + (dirFromThreatZ / th) * 1.1;
        const standHead = safeBlockAt(bot, standX, selfPos.y + 1, standZ);
        const standFloor = safeBlockAt(bot, standX, selfPos.y - 1, standZ);
        if (isOpaqueSolid(standHead) || !isOpaqueSolid(standFloor)) continue;
        const d = Math.hypot(standX - selfPos.x, standZ - selfPos.z);
        if (d < bestCoverDist) {
          bestCoverDist = d;
          nearestCover = {
            blockPos: { x: Math.floor(bx), y: Math.floor(selfPos.y), z: Math.floor(bz) },
            standPos: { x: Number(standX.toFixed(2)), y: Number(selfPos.y.toFixed(2)), z: Number(standZ.toFixed(2)) },
            distance: Number(d.toFixed(2)),
            coverFromHandle: rangedThreat.handle,
          };
        }
      }
    }
  }

  return {
    isEnclosed: overheadClearance <= 2 || wallBlockedCount >= 5,
    overheadClearance,
    flankBearings,
    openEscapeBearings: bearings,
    nearestCover,
  };
}

interface EntitySampleState {
  pos: Vec3Plain;
  atMs: number;
  velocity: Vec3Plain;
  handActiveSinceMs: number | null;
  fuseIgnitedSinceMs: number | null;
  lastSwingAtMs: number | null;
  lastHurtAtMs: number | null;
}

export interface BuildCombatSnapshotOptions {
  readonly maxDistance?: number;
  readonly nowMs?: number;
  readonly targetName?: string;
}

/**
 * 战斗实时感知器：订阅 `bot` 的挥臂/受击/tick 事件以追踪拉弓蓄力、苦力怕引信、速度与近敌动态，
 * 并可按需产出结构化 `CombatSnapshot`。
 */
export class CombatPerceptionTracker {
  readonly #now: () => number;
  readonly #entities = new Map<string, EntitySampleState>();
  readonly #events: CombatMicroEvent[] = [];
  #lastAttackCompletedAtMs = 0;
  #lastSelfPos: Vec3Plain | null = null;
  #lastSelfAtMs = 0;
  #lastSelfVel: Vec3Plain = { x: 0, y: 0, z: 0 };

  #attachedBot: BotLike | null = null;
  #onSwing: ((ent: unknown) => void) | null = null;
  #onHurt: ((ent: unknown) => void) | null = null;
  #onTick: (() => void) | null = null;
  #disposed = false;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  attach(bot: BotLike): void {
    if (this.#disposed || this.#attachedBot === bot) return;
    this.detach();
    this.#attachedBot = bot;

    const pushEvent = (ev: Omit<CombatMicroEvent, 'ageMs'>): void => {
      this.#events.push({ ...ev, ageMs: 0 });
      while (this.#events.length > MAX_EVENTS_RING) {
        this.#events.shift();
      }
    };

    const handleNameAndPos = (ent: unknown): { handle: string; name: string; pos: Vec3Plain | null } | null => {
      if (!ent || typeof ent !== 'object') return null;
      const idVal = readProp(ent, 'id');
      const handle = idVal !== undefined && idVal !== null ? String(idVal) : '';
      if (handle === '') return null;
      const name = normalizeMcBlockName(
        (typeof readProp(ent, 'name') === 'string' ? (readProp(ent, 'name') as string) : '') ||
        (typeof readProp(ent, 'displayName') === 'string' ? (readProp(ent, 'displayName') as string) : ''),
      );
      return { handle, name, pos: readPos(readProp(ent, 'position')) };
    };

    this.#onSwing = (ent: unknown): void => {
      const info = handleNameAndPos(ent);
      if (!info) return;
      const ts = this.#now();
      const prev = this.#entities.get(info.handle);
      if (prev) {
        prev.lastSwingAtMs = ts;
      } else if (info.pos) {
        this.#entities.set(info.handle, {
          pos: info.pos,
          atMs: ts,
          velocity: { x: 0, y: 0, z: 0 },
          handActiveSinceMs: null,
          fuseIgnitedSinceMs: null,
          lastSwingAtMs: ts,
          lastHurtAtMs: null,
        });
      }
      if (bot.entity?.id !== undefined && String(bot.entity.id) === info.handle) {
        this.#lastAttackCompletedAtMs = ts;
      } else {
        pushEvent({ ts, kind: 'swing', handle: info.handle, name: info.name });
      }
    };

    this.#onHurt = (ent: unknown): void => {
      const info = handleNameAndPos(ent);
      if (!info) return;
      const ts = this.#now();
      const prev = this.#entities.get(info.handle);
      if (prev) {
        prev.lastHurtAtMs = ts;
      } else if (info.pos) {
        this.#entities.set(info.handle, {
          pos: info.pos,
          atMs: ts,
          velocity: { x: 0, y: 0, z: 0 },
          handActiveSinceMs: null,
          fuseIgnitedSinceMs: null,
          lastSwingAtMs: null,
          lastHurtAtMs: ts,
        });
      }
      pushEvent({ ts, kind: 'hurt', handle: info.handle, name: info.name });
    };

    this.#onTick = (): void => {
      this.sampleBotState(bot);
    };

    const onFn = readProp(bot, 'on');
    if (typeof onFn === 'function') {
      (onFn as (ev: string, cb: (...args: unknown[]) => void) => void).call(bot, 'entitySwingArm', this.#onSwing);
      (onFn as (ev: string, cb: (...args: unknown[]) => void) => void).call(bot, 'entityHurt', this.#onHurt);
      (onFn as (ev: string, cb: (...args: unknown[]) => void) => void).call(bot, 'physicsTick', this.#onTick);
    }
  }

  detach(): void {
    const bot = this.#attachedBot;
    if (bot === null) return;
    const removeFn = readProp(bot, 'removeListener') ?? readProp(bot, 'off');
    if (typeof removeFn === 'function') {
      if (this.#onSwing) (removeFn as (ev: string, cb: (...a: unknown[]) => void) => void).call(bot, 'entitySwingArm', this.#onSwing);
      if (this.#onHurt) (removeFn as (ev: string, cb: (...a: unknown[]) => void) => void).call(bot, 'entityHurt', this.#onHurt);
      if (this.#onTick) (removeFn as (ev: string, cb: (...a: unknown[]) => void) => void).call(bot, 'physicsTick', this.#onTick);
    }
    this.#attachedBot = null;
    this.#onSwing = null;
    this.#onHurt = null;
    this.#onTick = null;
  }

  dispose(): void {
    this.#disposed = true;
    this.detach();
    this.#entities.clear();
    this.#events.length = 0;
  }

  recordSelfAttack(nowMs = this.#now()): void {
    this.#lastAttackCompletedAtMs = nowMs;
  }

  /** 手动或 tick 采样以更新实体速度/拉弓/引信状态。 */
  sampleBotState(bot: BotLike, nowMs = this.#now()): void {
    const selfPos = readPos(bot.entity?.position);
    if (selfPos !== null) {
      const explicitSelfVel = readPos(readProp(bot.entity, 'velocity'));
      if (explicitSelfVel !== null) {
        this.#lastSelfVel = explicitSelfVel;
      } else if (this.#lastSelfPos !== null && nowMs > this.#lastSelfAtMs) {
        const dt = (nowMs - this.#lastSelfAtMs) / 1000;
        if (dt >= 0.02 && dt <= 2.0) {
          this.#lastSelfVel = {
            x: (selfPos.x - this.#lastSelfPos.x) / dt,
            y: (selfPos.y - this.#lastSelfPos.y) / dt,
            z: (selfPos.z - this.#lastSelfPos.z) / dt,
          };
        }
      }
      this.#lastSelfPos = selfPos;
      this.#lastSelfAtMs = nowMs;
    }

    const ents = bot.entities;
    if (!ents || typeof ents !== 'object') return;
    const selfId = bot.entity?.id !== undefined ? String(bot.entity.id) : null;
    const aliveHandles = new Set<string>();

    for (const [key, raw] of Object.entries(ents)) {
      if (!raw || typeof raw !== 'object') continue;
      const handle = raw.id !== undefined ? String(raw.id) : key;
      if (selfId !== null && handle === selfId) continue;
      const pos = readPos(raw.position);
      if (pos === null) continue;
      aliveHandles.add(handle);

      const prev = this.#entities.get(handle);
      const explicitVel = readPos(readProp(raw, 'velocity'));
      let velocity: Vec3Plain = explicitVel ?? prev?.velocity ?? { x: 0, y: 0, z: 0 };
      if (explicitVel === null && prev !== undefined && nowMs > prev.atMs) {
        const dt = (nowMs - prev.atMs) / 1000;
        if (dt >= 0.02 && dt <= 2.0) {
          velocity = {
            x: (pos.x - prev.pos.x) / dt,
            y: (pos.y - prev.pos.y) / dt,
            z: (pos.z - prev.pos.z) / dt,
          };
        }
      }

      const handActive = isEntityHandActive(raw);
      const ignited = isCreeperIgnited(raw);
      const name = normalizeMcBlockName(raw.name ?? raw.displayName);
      const handActiveSinceMs = handActive
        ? prev?.handActiveSinceMs ?? (readNum(raw, 'handActiveMs') !== null ? nowMs - (readNum(raw, 'handActiveMs') ?? 0) : nowMs)
        : null;
      const fuseIgnitedSinceMs = ignited
        ? prev?.fuseIgnitedSinceMs ?? (readNum(raw, 'fuseElapsedMs') !== null ? nowMs - (readNum(raw, 'fuseElapsedMs') ?? 0) : nowMs)
        : null;

      if (handActive && !prev?.handActiveSinceMs) {
        this.#events.push({ ts: nowMs, kind: 'bow_draw', handle, name, ageMs: 0 });
      }
      if (ignited && !prev?.fuseIgnitedSinceMs) {
        this.#events.push({ ts: nowMs, kind: 'fuse_ignite', handle, name, ageMs: 0 });
      }
      while (this.#events.length > MAX_EVENTS_RING) this.#events.shift();

      this.#entities.set(handle, {
        pos,
        atMs: nowMs,
        velocity,
        handActiveSinceMs,
        fuseIgnitedSinceMs,
        lastSwingAtMs: prev?.lastSwingAtMs ?? readNum(raw, 'lastSwingAtMs'),
        lastHurtAtMs: prev?.lastHurtAtMs ?? readNum(raw, 'lastHurtAtMs'),
      });
    }

    for (const handle of [...this.#entities.keys()]) {
      if (!aliveHandles.has(handle)) {
        this.#entities.delete(handle);
      }
    }
  }

  buildSnapshot(bot: BotLike, opts: BuildCombatSnapshotOptions = {}): CombatSnapshot {
    const nowMs = opts.nowMs ?? this.#now();
    this.sampleBotState(bot, nowMs);

    const maxDistance =
      typeof opts.maxDistance === 'number' && Number.isFinite(opts.maxDistance)
        ? Math.max(4, Math.min(48, opts.maxDistance))
        : 24;
    const filterName = opts.targetName ? normalizeMcBlockName(opts.targetName) : '';

    const selfPos = readPos(bot.entity?.position) ?? { x: 0, y: 0, z: 0 };
    const selfYaw = typeof bot.entity?.yaw === 'number' && Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const selfPitch = typeof bot.entity?.pitch === 'number' && Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;
    const heldNameRaw = readProp(bot.heldItem, 'name');
    const heldItem = typeof heldNameRaw === 'string' && heldNameRaw !== '' ? normalizeMcBlockName(heldNameRaw) : null;
    const slots = bot.inventory?.slots;
    const offRaw = Array.isArray(slots) ? slots[45] : undefined;
    const offNameRaw = readProp(offRaw, 'name');
    const offHandItem = typeof offNameRaw === 'string' && offNameRaw !== '' ? normalizeMcBlockName(offNameRaw) : null;

    const gear = resolveSelfWeapons(bot, heldItem);
    const atkMinCd = heldItem?.endsWith('_axe') ? 950 : heldItem?.endsWith('_sword') ? 625 : 250;
    const sinceLastAtk = this.#lastAttackCompletedAtMs > 0 ? Math.max(0, nowMs - this.#lastAttackCompletedAtMs) : atkMinCd;
    const attackCooldownRemainingMs = Math.max(0, atkMinCd - sinceLastAtk);

    const controlState = readProp(bot, 'controlState') as Record<string, unknown> | undefined;
    const isUsingItem = readBool(bot, 'isUsingItem') ?? false;
    const selfView: CombatSelfView = {
      position: selfPos,
      velocity: this.#lastSelfVel,
      yaw: selfYaw,
      pitch: selfPitch,
      health: typeof bot.health === 'number' && Number.isFinite(bot.health) ? bot.health : 20,
      maxHealth: readNum(bot.entity, 'maxHealth') ?? 20,
      food: typeof bot.food === 'number' && Number.isFinite(bot.food) ? bot.food : 20,
      onGround: bot.entity?.onGround !== false,
      inWater: bot.entity?.isInWater === true,
      sprinting: Boolean(controlState?.['sprint']),
      sneaking: Boolean(controlState?.['sneak']),
      heldItem,
      offHandItem,
      hasShield: gear.hasShield,
      shieldRaised: gear.hasShield && (isUsingItem || offHandItem === 'shield' && readBool(bot, 'shieldRaised') === true),
      attackCooldownRemainingMs,
      hasBow: gear.hasBow,
      arrowCount: gear.arrowCount,
      weaponTier: gear.weaponTier,
      armorScore: gear.armorScore,
    };

    const enemies: CombatEnemyView[] = [];
    const projectiles: IncomingProjectileView[] = [];
    const selfId = bot.entity?.id !== undefined ? String(bot.entity.id) : null;
    const rawEnts = bot.entities && typeof bot.entities === 'object' ? Object.entries(bot.entities) : [];

    for (const [key, raw] of rawEnts) {
      if (!raw || typeof raw !== 'object') continue;
      const ent = raw as BotEntityLike;
      const handle = ent.id !== undefined ? String(ent.id) : key;
      if (selfId !== null && handle === selfId) continue;

      const pos = readPos(ent.position);
      if (pos === null) continue;
      const dx = pos.x - selfPos.x;
      const dy = pos.y - selfPos.y;
      const dz = pos.z - selfPos.z;
      const horizontalDistance = Math.hypot(dx, dz);
      const distance = Math.hypot(dx, dy, dz);
      if (distance > maxDistance) continue;

      const rawName = (typeof ent.name === 'string' && ent.name !== '' ? ent.name : ent.displayName) ?? '';
      const name = normalizeMcBlockName(rawName);
      const tracked = this.#entities.get(handle);
      const vel = tracked?.velocity ?? readPos(readProp(ent, 'velocity')) ?? { x: 0, y: 0, z: 0 };
      const speed = Math.hypot(vel.x, vel.y, vel.z);

      // Projectiles
      if (PROJECTILE_NAMES.has(name) || String(ent.type ?? '').toLowerCase() === 'projectile') {
        const toSelfLen = Math.max(EPS, distance);
        const ux = -dx / toSelfLen;
        const uy = -dy / toSelfLen;
        const uz = -dz / toSelfLen;
        const projHoriz = Math.hypot(vel.x, vel.z);
        const dot = speed > 0.05 ? (vel.x * ux + vel.y * uy + vel.z * uz) / speed : 0;
        const closingProj = vel.x * ux + vel.y * uy + vel.z * uz;
        const etaMs = closingProj > 0.2 ? Math.round((distance / closingProj) * 1000) : null;
        const lateralDodgeDir =
          projHoriz > 0.05
            ? {
                x: Number((-vel.z / projHoriz).toFixed(3)),
                z: Number((vel.x / projHoriz).toFixed(3)),
              }
            : horizontalDistance > EPS
              ? {
                  x: Number((-dz / horizontalDistance).toFixed(3)),
                  z: Number((dx / horizontalDistance).toFixed(3)),
                }
              : null;

        projectiles.push({
          id: handle,
          kind: name || 'projectile',
          position: pos,
          velocity: vel,
          speed: Number(speed.toFixed(3)),
          distance: Number(distance.toFixed(2)),
          headingToSelfDot: Number(dot.toFixed(3)),
          etaMs,
          lateralDodgeDir,
        });
        continue;
      }

      const category = classifyMcEntity({ name: ent.name, type: ent.type });
      const explicitNeutralTarget =
        filterName !== '' &&
        name === filterName &&
        category !== 'player' &&
        category !== 'knownAlly' &&
        CONDITIONAL_HOSTILE_MOB_NAMES.has(name);
      if (category !== 'hostileMob' && !explicitNeutralTarget) continue;
      if (filterName !== '' && name !== filterName) continue;

      const bearingRad = Math.atan2(-dx, -dz);
      const relativeAngleRad = normalizeSignedAngle(bearingRad - selfYaw);
      const toSelfUnitX = horizontalDistance > EPS ? -dx / horizontalDistance : 0;
      const toSelfUnitZ = horizontalDistance > EPS ? -dz / horizontalDistance : 0;
      const closingSpeed =
        (vel.x - this.#lastSelfVel.x) * toSelfUnitX + (vel.z - this.#lastSelfVel.z) * toSelfUnitZ;

      const enemyYaw = readNum(ent, 'headYaw') ?? readNum(ent, 'yaw');
      const enemyPitch = readNum(ent, 'pitch');
      let facingSelfDot: number | null = null;
      if (enemyYaw !== null && horizontalDistance > EPS) {
        const fx = -Math.sin(enemyYaw);
        const fz = -Math.cos(enemyYaw);
        facingSelfDot = Number((fx * toSelfUnitX + fz * toSelfUnitZ).toFixed(3));
      }

      const handActive = isEntityHandActive(ent);
      const explicitHandMs = readNum(ent, 'handActiveMs');
      const handActiveMs =
        explicitHandMs !== null
          ? Math.max(0, Math.round(explicitHandMs))
          : handActive && tracked?.handActiveSinceMs
            ? Math.max(0, nowMs - tracked.handActiveSinceMs)
            : 0;

      const ignited = isCreeperIgnited(ent);
      const explicitFuseMs = readNum(ent, 'fuseElapsedMs');
      const fuseElapsedMs =
        explicitFuseMs !== null
          ? Math.max(0, Math.round(explicitFuseMs))
          : ignited && tracked?.fuseIgnitedSinceMs
            ? Math.max(0, nowMs - tracked.fuseIgnitedSinceMs)
            : 0;
      const fuseRemainingEstMs = ignited ? Math.max(0, CREEPER_FUSE_DURATION_MS - fuseElapsedMs) : null;

      const lastSwingMsAgo =
        tracked?.lastSwingAtMs != null ? Math.max(0, nowMs - tracked.lastSwingAtMs) : readNum(ent, 'lastSwingMsAgo');
      const lastHurtMsAgo =
        tracked?.lastHurtAtMs != null ? Math.max(0, nowMs - tracked.lastHurtAtMs) : readNum(ent, 'lastHurtMsAgo');

      const entHeld = normalizeMcBlockName(
        typeof ent.heldItem?.name === 'string'
          ? ent.heldItem.name
          : typeof readProp(ent.equipment?.[0], 'name') === 'string'
            ? (readProp(ent.equipment?.[0], 'name') as string)
            : '',
      );

      enemies.push({
        handle,
        name: name || 'hostile',
        role: classifyEnemyRole(name),
        position: pos,
        distance: Number(distance.toFixed(2)),
        horizontalDistance: Number(horizontalDistance.toFixed(2)),
        dy: Number(dy.toFixed(2)),
        bearingRad: Number(bearingRad.toFixed(3)),
        relativeAngleRad: Number(relativeAngleRad.toFixed(3)),
        velocity: {
          x: Number(vel.x.toFixed(3)),
          y: Number(vel.y.toFixed(3)),
          z: Number(vel.z.toFixed(3)),
        },
        speed: Number(speed.toFixed(3)),
        closingSpeed: Number(closingSpeed.toFixed(3)),
        yaw: enemyYaw,
        pitch: enemyPitch,
        facingSelfDot,
        facingSelf: facingSelfDot !== null ? facingSelfDot >= 0.72 : false,
        hasLineOfSight: computeLineOfSight(bot, selfPos, pos),
        heldItem: entHeld !== '' ? entHeld : null,
        isDrawingBow: handActive && (isRangedHostile(name) || entHeld === 'bow' || entHeld === 'crossbow'),
        handActiveMs,
        isIgnited: ignited,
        fuseElapsedMs,
        fuseRemainingEstMs,
        lastSwingMsAgo,
        lastHurtMsAgo,
        onGround: readBool(ent, 'onGround'),
        inWater: readBool(ent, 'isInWater'),
        health: readNum(ent, 'health'),
      });
    }

    // Prioritize imminent ignited creepers, active ranged threats, then closest enemy
    enemies.sort((a, b) => {
      if (a.isIgnited !== b.isIgnited) return a.isIgnited ? -1 : 1;
      return a.distance - b.distance;
    });
    projectiles.sort((a, b) => a.distance - b.distance);

    const uniqueTypes = [...new Set(enemies.map((e) => e.name))].sort();
    const count = enemies.length;
    const countTier: CountTier = count <= 1 ? 'single' : count === 2 ? 'pair' : 'pack';

    const terrainInfo = inspectEscapeBearings(bot, selfPos, enemies);
    const terrain: CombatTerrainView = {
      isEnclosed: terrainInfo.isEnclosed,
      overheadClearance: terrainInfo.overheadClearance,
      flankBearings: terrainInfo.flankBearings,
      openEscapeBearings: terrainInfo.openEscapeBearings,
      nearestCover: terrainInfo.nearestCover,
    };

    return {
      observedAtMs: nowMs,
      self: selfView,
      enemies,
      composition: {
        foeKey: uniqueTypes.length > 0 ? uniqueTypes.join('+') : 'none',
        types: uniqueTypes,
        count,
        countTier,
        hasRanged: enemies.some((e) => e.role === 'ranged'),
        hasExplosive: enemies.some((e) => e.role === 'explosive'),
        hasMelee: enemies.some((e) => e.role === 'melee' || e.role === 'boss'),
      },
      projectiles,
      terrain,
      recentEvents: this.#events
        .slice(-MAX_EVENTS_RING)
        .map((e) => ({ ...e, ageMs: Math.max(0, nowMs - e.ts) })),
    };
  }
}
