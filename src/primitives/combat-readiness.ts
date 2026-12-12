/**
 * 确定性近战 / 协同接战就绪度评估原语（Combat Readiness Evaluator）。
 *
 * 定位：
 *   - 纯确定性数学与红线规则函数，零 LLM / 零随机 / 零副作用；
 *   - 供行为沙盒 `api.sense.combatReadiness`、P2 自卫 / 协同插队与 `mc-world-view` 共用；
 *   - 与 P1 毫秒级反射通道正交：P1 永远保持非攻击（anti-stunlock / 举盾 / 撤步），
 *     P2 仅在通过所有硬红线且就绪度为 `engage` / `skirmish_assist` 时才允许近战反击或协同护主。
 */

import { normalizeMcBlockName } from '../runtime/supervisor.js';
import type { BlockPos, McBotLike } from './world.js';
import { scanNearbyHostiles } from './world.js';

export type CombatReadinessAction = 'engage' | 'skirmish_assist' | 'retreat';

export type CombatRedlineReason =
  | 'creeper_proximity'
  | 'low_hp'
  | 'starving'
  | 'unarmed'
  | 'outnumbered'
  | 'ranged_without_shield'
  | 'skirmish_low_hp';

export interface CombatHostileInput {
  readonly handle?: string;
  readonly name: string;
  readonly distance: number;
  readonly rawDistance?: number;
  readonly position?: BlockPos;
  readonly isCreeper?: boolean;
  readonly isRanged?: boolean;
  readonly isHighThreat?: boolean;
}

export interface CombatReadinessInput {
  readonly hp: number;
  readonly food: number;
  readonly heldItemName?: string | null;
  readonly offHandItemName?: string | null;
  readonly inventoryItems?: readonly { readonly name: string; readonly count: number }[];
  readonly equippedArmorNames?: readonly (string | null | undefined)[];
  readonly armorScoreOverride?: number | null;
  readonly hostiles: readonly CombatHostileInput[];
  readonly ownerFightingNearby?: boolean;
  readonly ownerDistance?: number | null;
  readonly ownerPosition?: BlockPos | null;
  readonly targetName?: string | null;
  readonly targetHandle?: string | null;
  readonly targetIsCreeper?: boolean;
  readonly maxDistance?: number;
  /** Boss 扩展告警半径上限（4..16，默认 16；用于视距 < 16 时收紧 Boss 16m 豁免，常规评估半径仍由 maxDistance 决定）。 */
  readonly bossMaxDistance?: number;
  readonly isTargetWithinRadius?: (pos: BlockPos, handle?: string) => boolean;
  readonly rejectBystanderFallback?: boolean;
  readonly confinedSpace?: boolean;
  /** 显式放开危险接敌限制：忽略硬撤退红线（仍在 hardRedlines 报告供参考）、允许迎战苦力怕与高阶 Boss。 */
  readonly ignoreDanger?: boolean;
}

export interface CombatRecommendedTarget {
  readonly handle: string | null;
  readonly name: string;
  readonly distance: number;
  readonly position: BlockPos | null;
  readonly isRanged: boolean;
}

export interface CombatReadinessResult {
  readonly action: CombatReadinessAction;
  readonly reason: string;
  readonly hardRedline: CombatRedlineReason | null;
  readonly hardRedlines: readonly CombatRedlineReason[];
  readonly weaponTier: number;
  readonly bestWeapon: string | null;
  readonly hasShield: boolean;
  readonly shieldEquipped: boolean;
  readonly shieldBonus: number;
  readonly hp: number;
  readonly food: number;
  readonly hpScore: number;
  readonly armorScore: number;
  readonly powerScore: number;
  readonly rawThreatScore: number;
  readonly effectiveThreatScore: number;
  readonly creeperWithinRedline: boolean;
  readonly nearestCreeperPosition: BlockPos | null;
  readonly nearestThreatPosition: BlockPos | null;
  readonly hostilesWithin8: number;
  readonly hostilesWithin12: number;
  readonly rangedOrHighThreatCount: number;
  readonly ownerFightingNearby: boolean;
  readonly recommendedTarget: CombatRecommendedTarget | null;
}

export const CREEPER_REDLINE_DISTANCE = 6.5;
export const OUTNUMBERED_RADIUS = 8;
export const THREAT_EVAL_RADIUS = 12;

const RANGED_HOSTILE_NAMES = new Set([
  'skeleton',
  'stray',
  'bogged',
  'pillager',
  'witch',
  'blaze',
  'ghast',
  'breeze',
  'evoker',
  'illusioner',
]);

const HIGH_THREAT_HOSTILE_NAMES = new Set([
  ...RANGED_HOSTILE_NAMES,
  'warden',
  'wither',
  'ender_dragon',
  'ravager',
  'vindicator',
  'piglin_brute',
  'elder_guardian',
  'wither_skeleton',
  'hoglin',
  'zoglin',
  'guardian',
]);

const APEX_BOSS_THREAT_NAMES = new Set([
  'warden',
  'wither',
  'ender_dragon',
]);

const HEAVY_BOSS_THREAT_NAMES = new Set([
  'ravager',
  'evoker',
  'elder_guardian',
]);

const ELITE_THREAT_NAMES = new Set([
  'vindicator',
  'piglin_brute',
  'blaze',
  'ghast',
  'witch',
  'wither_skeleton',
  'hoglin',
  'zoglin',
]);

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function clampFinite(value: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

/**
 * 将单件主手武器 / 攻击工具映射为战斗阶梯分（0–4）：
 *   4: iron_sword / diamond_sword / netherite_sword / trident / mace
 *   3: stone_sword / iron_axe / diamond_axe / netherite_axe
 *   2: wooden_sword / golden_sword / stone_axe / golden_axe
 *   1: pickaxe / shovel / wooden_axe
 *   0: 无武器或非战斗工具
 */
export function classifyWeaponTier(itemName: string | null | undefined): {
  readonly tier: number;
  readonly preference: number;
} {
  const n = normalizeMcBlockName(itemName);
  if (n === '') return { tier: 0, preference: 0 };

  if (n === 'netherite_sword') return { tier: 4, preference: 44 };
  if (n === 'diamond_sword') return { tier: 4, preference: 43 };
  if (n === 'iron_sword') return { tier: 4, preference: 42 };
  if (n === 'trident' || n === 'mace') return { tier: 4, preference: 41 };

  if (n === 'stone_sword') return { tier: 3, preference: 34 };
  if (n === 'netherite_axe') return { tier: 3, preference: 33 };
  if (n === 'diamond_axe') return { tier: 3, preference: 32 };
  if (n === 'iron_axe') return { tier: 3, preference: 31 };
  if (n === 'bow' || n === 'crossbow') return { tier: 3, preference: 30 };

  if (n === 'wooden_sword') return { tier: 2, preference: 24 };
  if (n === 'golden_sword') return { tier: 2, preference: 23 };
  if (n === 'stone_axe') return { tier: 2, preference: 22 };
  if (n === 'golden_axe') return { tier: 2, preference: 21 };

  if (n === 'wooden_axe') return { tier: 1, preference: 15 };
  if (n.endsWith('_pickaxe')) return { tier: 1, preference: 13 };
  if (n.endsWith('_shovel')) return { tier: 1, preference: 11 };

  return { tier: 0, preference: 0 };
}

/**
 * 从当前手持与背包物列表中挑选最佳近战武器 / 应急攻击工具。
 */
export function selectBestWeapon(
  heldItemName: string | null | undefined,
  inventoryItems: readonly { readonly name: string; readonly count: number }[] | undefined,
): { readonly bestWeapon: string | null; readonly weaponTier: number } {
  let bestWeapon: string | null = null;
  let bestTier = 0;
  let bestPref = 0;

  const consider = (rawName: string | null | undefined): void => {
    const norm = normalizeMcBlockName(rawName);
    if (norm === '') return;
    const { tier, preference } = classifyWeaponTier(norm);
    if (tier <= 0) return;
    if (tier > bestTier || (tier === bestTier && preference > bestPref)) {
      bestWeapon = norm;
      bestTier = tier;
      bestPref = preference;
    }
  };

  consider(heldItemName);
  if (Array.isArray(inventoryItems)) {
    for (const item of inventoryItems) {
      if (!item || typeof item.name !== 'string') continue;
      if (typeof item.count === 'number' && item.count <= 0) continue;
      consider(item.name);
    }
  }

  return { bestWeapon, weaponTier: bestTier };
}

/**
 * 从当前手持与背包物中挑选最佳**近战**武器（显式排除 `bow` / `crossbow`，供近战追砍分支使用）。
 */
export function selectBestMeleeWeapon(
  heldItemName: string | null | undefined,
  inventoryItems:
    | readonly { readonly name?: string | null | undefined; readonly count?: number | null | undefined }[]
    | undefined,
): { readonly bestWeapon: string | null; readonly weaponTier: number } {
  const filteredHeld = (() => {
    const n = normalizeMcBlockName(heldItemName);
    return n === 'bow' || n === 'crossbow' ? null : heldItemName;
  })();
  const filteredInv = Array.isArray(inventoryItems)
    ? inventoryItems
        .filter(
          (it): it is { readonly name: string; readonly count?: number | null | undefined } =>
            Boolean(it) && typeof it.name === 'string' && normalizeMcBlockName(it.name) !== 'bow' && normalizeMcBlockName(it.name) !== 'crossbow',
        )
        .map((it) => ({
          name: it.name,
          count: typeof it.count === 'number' && Number.isFinite(it.count) ? it.count : 1,
        }))
    : undefined;
  return selectBestWeapon(filteredHeld, filteredInv);
}

/**
 * 计算已穿戴护甲的确定性评分（0–2 分）。
 */
export function scoreEquippedArmor(
  armorNames: readonly (string | null | undefined)[],
): number {
  let raw = 0;
  for (const rawName of armorNames) {
    const n = normalizeMcBlockName(rawName);
    if (n === '') continue;
    const isChest = n.endsWith('_chestplate');
    if (n.startsWith('netherite_') || n.startsWith('diamond_')) {
      raw += isChest ? 0.9 : 0.7;
    } else if (n.startsWith('iron_') || n.startsWith('chainmail_')) {
      raw += isChest ? 0.65 : 0.45;
    } else if (n === 'turtle_helmet') {
      raw += 0.4;
    } else if (n.startsWith('leather_') || n.startsWith('golden_')) {
      raw += isChest ? 0.35 : 0.22;
    }
  }
  return round2(Math.max(0, Math.min(2, raw)));
}

export function isBossThreatName(name: string): boolean {
  const n = normalizeMcBlockName(name);
  return APEX_BOSS_THREAT_NAMES.has(n) || HEAVY_BOSS_THREAT_NAMES.has(n);
}

export function isHighThreatHostile(name: string): boolean {
  return HIGH_THREAT_HOSTILE_NAMES.has(normalizeMcBlockName(name));
}

export function isRangedHostile(name: string): boolean {
  return RANGED_HOSTILE_NAMES.has(normalizeMcBlockName(name));
}

function baseHostileThreat(h: CombatHostileInput, name: string): number {
  if (h.isCreeper === true || name === 'creeper') return 3.5;
  if (APEX_BOSS_THREAT_NAMES.has(name)) return 14.0;
  if (HEAVY_BOSS_THREAT_NAMES.has(name)) return 7.5;
  if (ELITE_THREAT_NAMES.has(name)) return 3.0;
  if (h.isRanged === true || RANGED_HOSTILE_NAMES.has(name)) return 2.2;
  if (h.isHighThreat === true) return 2.8;
  return 1.8;
}

function distanceMultiplier(distance: number): number {
  if (distance <= 4.5) return 1.15;
  if (distance <= OUTNUMBERED_RADIUS) return 1.0;
  return 0.75;
}

/**
 * 纯确定性战斗就绪度评估：输出 `'engage' | 'skirmish_assist' | 'retreat'` 及清晰结构化依据。
 */
export function evaluateCombatReadiness(input: CombatReadinessInput): CombatReadinessResult {
  const hp = clampFinite(input.hp, 0, 0, 100);
  const food = clampFinite(input.food, 0, 0, 20);
  const ownerFightingNearby = input.ownerFightingNearby === true;

  const { bestWeapon, weaponTier } = selectBestWeapon(input.heldItemName, input.inventoryItems);

  const offHand = normalizeMcBlockName(input.offHandItemName);
  const shieldEquipped = offHand === 'shield';
  const shieldInInventory = Array.isArray(input.inventoryItems)
    ? input.inventoryItems.some(
        (it) => it && normalizeMcBlockName(it.name) === 'shield' && it.count > 0,
      )
    : false;
  const hasShield = shieldEquipped || shieldInInventory;

  const hpScore = hp >= 14 ? 2 : hp >= 11 ? 1.5 : hp >= 8 ? 1 : 0;
  const armorScore =
    typeof input.armorScoreOverride === 'number' && Number.isFinite(input.armorScoreOverride)
      ? round2(Math.max(0, Math.min(2, input.armorScoreOverride)))
      : scoreEquippedArmor(input.equippedArmorNames ?? []);

  const isBossMob = (name: string): boolean =>
    APEX_BOSS_THREAT_NAMES.has(name) || HEAVY_BOSS_THREAT_NAMES.has(name);
  const evalRadius =
    typeof input.maxDistance === 'number' && Number.isFinite(input.maxDistance)
      ? Math.max(4, Math.min(24, input.maxDistance))
      : THREAT_EVAL_RADIUS;
  const bossRadius =
    typeof input.bossMaxDistance === 'number' && Number.isFinite(input.bossMaxDistance)
      ? Math.max(4, Math.min(16, input.bossMaxDistance))
      : 16;
  const baseThreatRadius = Math.min(THREAT_EVAL_RADIUS, evalRadius);

  const isWithinTargetRadius = (h: {
    readonly position?: BlockPos;
    readonly handle?: string;
  }): boolean =>
    input.isTargetWithinRadius === undefined ||
    !h.position ||
    input.isTargetWithinRadius(h.position, h.handle);

  const normalizedHostiles = (Array.isArray(input.hostiles) ? input.hostiles : [])
    .filter((h) => h && typeof h.name === 'string' && Number.isFinite(h.distance) && h.distance >= 0)
    .map((h) => {
      const name = normalizeMcBlockName(h.name);
      const isCreeper = h.isCreeper === true || name === 'creeper';
      const isRanged = h.isRanged === true || RANGED_HOSTILE_NAMES.has(name);
      const isHighThreat =
        h.isHighThreat === true || isRanged || HIGH_THREAT_HOSTILE_NAMES.has(name);
      const evalDistance =
        typeof h.rawDistance === 'number' && Number.isFinite(h.rawDistance) && h.rawDistance >= 0
          ? h.rawDistance
          : h.distance;
      return {
        ...h,
        name,
        isCreeper,
        isRanged,
        isHighThreat,
        evalDistance,
      };
    })
    .filter(
      (h) =>
        isWithinTargetRadius(h) ||
        h.evalDistance <= baseThreatRadius ||
        (h.evalDistance <= bossRadius && isBossMob(h.name)),
    )
    .sort((a, b) => a.evalDistance - b.evalDistance);

  const targetName = normalizeMcBlockName(input.targetName);
  const targetIsCreeper = input.targetIsCreeper === true || targetName === 'creeper';
  const requestedHandle =
    typeof input.targetHandle === 'string' && input.targetHandle.trim() !== ''
      ? input.targetHandle.trim()
      : null;

  const hostilesInEvalList = normalizedHostiles.filter(
    (h) =>
      h.evalDistance <= evalRadius ||
      (h.evalDistance <= bossRadius && isBossMob(h.name)),
  );
  const creeperClose = hostilesInEvalList.some(
    (h) => h.isCreeper && h.evalDistance <= CREEPER_REDLINE_DISTANCE,
  );
  const ignoreDanger = input.ignoreDanger === true;
  const creeperWithinRedline =
    !ignoreDanger && (targetIsCreeper || creeperClose);
  const hostilesWithin8List = hostilesInEvalList.filter(
    (h) => h.evalDistance <= OUTNUMBERED_RADIUS,
  );
  const hostilesWithin12List = hostilesInEvalList.filter(
    (h) =>
      h.evalDistance <= baseThreatRadius ||
      (h.evalDistance <= bossRadius && isBossMob(h.name)),
  );

  const rangedOrHighThreatCount = hostilesInEvalList.filter(
    (h) => h.isRanged || h.isHighThreat,
  ).length;
  const hasRangedThreat = hostilesInEvalList.some((h) => h.isRanged);

  const shieldBonus = !hasShield
    ? 0
    : (shieldEquipped ? 1.5 : 1.2) + (hasRangedThreat ? 1.0 : 0);

  const powerScore = round2(weaponTier + shieldBonus + hpScore + armorScore);

  let rawThreatSum = 0;
  for (const h of hostilesInEvalList) {
    rawThreatSum += baseHostileThreat(h, h.name) * distanceMultiplier(h.evalDistance);
  }
  if (hostilesInEvalList.length >= 2) {
    rawThreatSum += 0.8 * (hostilesInEvalList.length - 1);
  }
  const rawThreatScore = round2(rawThreatSum);
  const effectiveThreatScore = round2(
    ownerFightingNearby ? rawThreatScore * 0.65 : rawThreatScore,
  );

  // 推荐近战目标（默认避让苦力怕与末地水晶，ignoreDanger=true 时放行苦力怕；末地水晶仅在显式指定 handle 时放行；优先选定目标或离主人 <=10m 的敌怪）
  const OWNER_ASSIST_TARGET_RADIUS = 10;
  const fightableCandidates = hostilesInEvalList.filter(
    (h) =>
      (ignoreDanger || !h.isCreeper) &&
      (h.name !== 'end_crystal' || (requestedHandle !== null && h.handle === requestedHandle)) &&
      isWithinTargetRadius(h),
  );
  const pickNearestToOwner = (
    op: { readonly x: number; readonly y: number; readonly z: number },
  ): (typeof fightableCandidates)[number] | null => {
    let best: (typeof fightableCandidates)[number] | null = null;
    let bestDistSq = Number.POSITIVE_INFINITY;
    for (const cand of fightableCandidates) {
      if (!cand.position) continue;
      const dx = cand.position.x - op.x;
      const dy = cand.position.y - op.y;
      const dz = cand.position.z - op.z;
      if (Math.hypot(dx, dz) > OWNER_ASSIST_TARGET_RADIUS || Math.abs(dy) > 6) continue;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = cand;
      }
    }
    return best;
  };
  let recommendedTarget: CombatRecommendedTarget | null = null;
  if (fightableCandidates.length > 0) {
    let picked: (typeof fightableCandidates)[number] | null = null;
    if (requestedHandle !== null) {
      picked = fightableCandidates.find((h) => h.handle === requestedHandle) ?? null;
      if (picked === null && ownerFightingNearby && input.ownerPosition) {
        picked = pickNearestToOwner(input.ownerPosition);
      }
    } else if (ownerFightingNearby && input.ownerPosition) {
      picked = pickNearestToOwner(input.ownerPosition);
    } else if (input.rejectBystanderFallback !== true) {
      picked = fightableCandidates[0] ?? null;
    }
    if (picked !== null) {
      recommendedTarget = {
        handle: picked.handle ?? null,
        name: picked.name,
        distance: round2(picked.evalDistance),
        position: picked.position ?? null,
        isRanged: picked.isRanged,
      };
    }
  }

  const nearestCreeper = hostilesInEvalList.find((h) => h.isCreeper && h.position);
  const nearestCreeperPosition = nearestCreeper?.position ?? null;
  const nearestThreat = hostilesInEvalList.find((h) => h.position);
  const nearestThreatPosition = nearestThreat?.position ?? null;

  const ownerCloseBesideBot =
    ownerFightingNearby &&
    typeof input.ownerDistance === 'number' &&
    Number.isFinite(input.ownerDistance) &&
    input.ownerDistance <= 6;

  const activeRedlines: CombatRedlineReason[] = [];
  if (creeperWithinRedline) activeRedlines.push('creeper_proximity');
  if (hp <= 6) activeRedlines.push('low_hp');
  if (food <= 2) activeRedlines.push('starving');
  if (hostilesWithin8List.length >= 3 && !ownerCloseBesideBot) activeRedlines.push('outnumbered');
  if (rangedOrHighThreatCount >= 2 && !hasShield) activeRedlines.push('ranged_without_shield');
  if (weaponTier <= 0) activeRedlines.push('unarmed');
  if (ownerFightingNearby && hp <= 8 && hostilesInEvalList.length > 0) {
    activeRedlines.push('skirmish_low_hp');
  }

  const buildResult = (
    action: CombatReadinessAction,
    reason: string,
    hardRedline: CombatRedlineReason | null,
  ): CombatReadinessResult => ({
    action,
    reason,
    hardRedline,
    hardRedlines: activeRedlines,
    weaponTier,
    bestWeapon,
    hasShield,
    shieldEquipped,
    shieldBonus: round2(shieldBonus),
    hp: round2(hp),
    food: round2(food),
    hpScore,
    armorScore,
    powerScore,
    rawThreatScore,
    effectiveThreatScore,
    creeperWithinRedline,
    nearestCreeperPosition,
    nearestThreatPosition,
    hostilesWithin8: hostilesWithin8List.length,
    hostilesWithin12: hostilesWithin12List.length,
    rangedOrHighThreatCount,
    ownerFightingNearby,
    recommendedTarget,
  });

  // --- 硬撤退红线检查（ignoreDanger=true 时仅作只读报告，不强制撤退） ---
  if (!ignoreDanger) {
    if (creeperWithinRedline) {
      return buildResult(
        'retreat',
        '附近或目标存在苦力怕（<= 6.5 格），禁止近战接敌并优先避让撤退',
        'creeper_proximity',
      );
    }
    if (hp <= 6) {
      return buildResult(
        'retreat',
        `当前生命过低（${round2(hp)} <= 6），优先脱离战斗并恢复`,
        'low_hp',
      );
    }
    if (food <= 2) {
      return buildResult(
        'retreat',
        `当前饥饿过低（${round2(food)} <= 2），无力持续战斗且急需进食`,
        'starving',
      );
    }
    if (hostilesWithin8List.length >= 3 && !ownerCloseBesideBot) {
      return buildResult(
        'retreat',
        `8 格内有 ${hostilesWithin8List.length} 名敌怪围攻且无玩家在 6 格内并肩协战，优先撤离避免被围死`,
        'outnumbered',
      );
    }
    if (rangedOrHighThreatCount >= 2 && !hasShield) {
      return buildResult(
        'retreat',
        `${evalRadius} 格内存在 ${rangedOrHighThreatCount} 名远程或高危敌怪且无盾牌防护，优先规避`,
        'ranged_without_shield',
      );
    }
    if (weaponTier <= 0) {
      return buildResult(
        'retreat',
        '当前空手且无可用近战武器或攻击工具，不应硬拼',
        'unarmed',
      );
    }
  }

  // --- 战力 vs 威胁度比较 ---
  if (hostilesInEvalList.length === 0) {
    return buildResult(
      'engage',
      `武器与状态就绪，${evalRadius} 格内暂无敌对威胁`,
      null,
    );
  }

  if (
    ignoreDanger &&
    weaponTier >= 3 &&
    hostilesInEvalList.some((h) => isBossMob(h.name))
  ) {
    return buildResult(
      'engage',
      `ignoreDanger 显式迎战 Boss（weaponTier=${weaponTier}, hp=${round2(hp)}），放行高阶首领接战`,
      null,
    );
  }

  if (ownerFightingNearby) {
    // 协同作战模式下，“伴战/游击辅助（skirmish_assist）”抬高撤退底线至 hp <= 8；
    // 仅当单挑优势足够大且血量尚可（> 8）时主动 `engage`，否则依据折扣后威胁判断是否 `skirmish_assist`。
    if (hp <= 8) {
      return buildResult(
        'retreat',
        `主人交战中但自身生命偏低（${round2(hp)} <= 8），触发协同安全底线撤步回避`,
        'skirmish_low_hp',
      );
    }
    if (powerScore >= rawThreatScore + 0.5) {
      return buildResult(
        'engage',
        `战力占优（${powerScore} >= 单挑阈值 ${round2(rawThreatScore + 0.5)}），可主动协助清剿`,
        null,
      );
    }
    if (powerScore >= effectiveThreatScore) {
      return buildResult(
        'skirmish_assist',
        `主人协同接战（威胁折算 ${rawThreatScore} -> ${effectiveThreatScore}，我方战力 ${powerScore}），切入游击护主`,
        null,
      );
    }
    return buildResult(
      'retreat',
      `即便计入主人协同折算，敌方威胁（${effectiveThreatScore}）仍高于当前战力（${powerScore}），建议拉扯避险`,
      null,
    );
  }

  if (powerScore >= rawThreatScore) {
    return buildResult(
      'engage',
      `单兵战力充足（${powerScore} >= 威胁 ${rawThreatScore}），可受控反击或清剿`,
      null,
    );
  }

  if (
    input.confinedSpace === true &&
    weaponTier >= 2 &&
    hp > 6 &&
    !creeperWithinRedline &&
    rangedOrHighThreatCount === 1 &&
    hostilesWithin8List.length <= 2 &&
    powerScore + 1.0 >= rawThreatScore
  ) {
    return buildResult(
      'engage',
      '退路受限且遭远程敌怪压制，持武器直接冲脸清剿优于贴墙硬扛',
      null,
    );
  }

  return buildResult(
    'retreat',
    `敌方威胁（${rawThreatScore}）高于当前单兵战力（${powerScore}），建议后撤或呼应主机位`,
    null,
  );
}

/**
 * 从实时或模拟 `McBotLike` 读取护甲槽位名称（Mineflayer 5/6/7/8 + entity.equipment 兼容）。
 */
export function readEquippedArmorNames(bot: McBotLike | null | undefined): readonly string[] {
  if (!bot) return [];
  const names: string[] = [];
  const slots = bot.inventory?.slots;
  if (Array.isArray(slots)) {
    for (const idx of [5, 6, 7, 8]) {
      const raw = slots[idx]?.name;
      if (typeof raw === 'string' && raw.trim() !== '') {
        names.push(normalizeMcBlockName(raw));
      }
    }
  }
  if (names.length === 0) {
    const entity = bot.entity as { readonly equipment?: readonly ({ readonly name?: unknown } | null | undefined)[] } | null;
    const eq = entity?.equipment;
    if (Array.isArray(eq)) {
      // Mineflayer entity.equipment: [hand, off-hand, feet, legs, torso, head]
      for (const idx of [2, 3, 4, 5]) {
        const raw = eq[idx]?.name;
        if (typeof raw === 'string' && raw.trim() !== '') {
          names.push(normalizeMcBlockName(raw));
        }
      }
    }
  }
  return names;
}

/**
 * 基于 `McBotLike` 快速组装 `CombatReadinessInput` 并执行评估。
 */
export function assessBotCombatReadiness(
  bot: McBotLike | null | undefined,
  options?: {
    readonly maxDistance?: number;
    readonly bossMaxDistance?: number;
    readonly ownerFightingNearby?: boolean;
    readonly ownerDistance?: number | null;
    readonly ownerPosition?: BlockPos | null;
    readonly targetName?: string | null;
    readonly targetHandle?: string | null;
    readonly targetIsCreeper?: boolean;
    readonly hpOverride?: number | null;
    readonly foodOverride?: number | null;
    readonly isTargetWithinRadius?: (pos: BlockPos, handle?: string) => boolean;
    readonly isHostileVisible?: (hostile: CombatHostileInput) => boolean;
    readonly rejectBystanderFallback?: boolean;
    readonly confinedSpace?: boolean;
    readonly ignoreDanger?: boolean;
  },
): CombatReadinessResult {
  const rawItems = typeof bot?.inventory?.items === 'function' ? bot.inventory.items() : [];
  const inventoryItems = rawItems
    .filter((it) => it && typeof it.name === 'string' && it.name.trim() !== '')
    .map((it) => ({
      name: normalizeMcBlockName(it.name),
      count: typeof it.count === 'number' && Number.isFinite(it.count) ? it.count : 1,
    }));

  const heldItemName =
    typeof bot?.heldItem?.name === 'string' && bot.heldItem.name.trim() !== ''
      ? normalizeMcBlockName(bot.heldItem.name)
      : null;
  const offHandSlotRaw = bot?.inventory?.slots?.[45]?.name;
  const offHandItemName =
    typeof offHandSlotRaw === 'string' && offHandSlotRaw.trim() !== ''
      ? normalizeMcBlockName(offHandSlotRaw)
      : null;

  const hp =
    typeof options?.hpOverride === 'number' && Number.isFinite(options.hpOverride)
      ? options.hpOverride
      : typeof bot?.health === 'number' && Number.isFinite(bot.health)
        ? bot.health
        : 0;
  const food =
    typeof options?.foodOverride === 'number' && Number.isFinite(options.foodOverride)
      ? options.foodOverride
      : typeof bot?.food === 'number' && Number.isFinite(bot.food)
        ? bot.food
        : 0;

  const requestedDistance =
    typeof options?.maxDistance === 'number' && Number.isFinite(options.maxDistance)
      ? Math.max(4, Math.min(24, options.maxDistance))
      : THREAT_EVAL_RADIUS;
  const bossDistance =
    typeof options?.bossMaxDistance === 'number' && Number.isFinite(options.bossMaxDistance)
      ? Math.max(4, Math.min(16, options.bossMaxDistance))
      : 16;
  const scanDistance = Math.max(bossDistance, requestedDistance);

  const selfPos = bot?.entity?.position;
  const rawEntities =
    bot?.entities && typeof bot.entities === 'object'
      ? (bot.entities as Readonly<Record<string, { readonly id?: unknown; readonly position?: BlockPos | null } | undefined>>)
      : null;
  const lookupRawDistance = (handle: string | undefined, fallbackDist: number): number => {
    if (!handle || !selfPos || !rawEntities) return fallbackDist;
    let rawEnt = Object.hasOwn(rawEntities, handle) ? rawEntities[handle] : undefined;
    if (!rawEnt) {
      for (const candidate of Object.values(rawEntities)) {
        if (
          candidate &&
          candidate.id !== undefined &&
          candidate.id !== null &&
          String(candidate.id) === handle
        ) {
          rawEnt = candidate;
          break;
        }
      }
    }
    const entPos = rawEnt?.position;
    if (!entPos || !Number.isFinite(entPos.x) || !Number.isFinite(entPos.y) || !Number.isFinite(entPos.z)) {
      return fallbackDist;
    }
    const d = Math.hypot(entPos.x - selfPos.x, entPos.y - selfPos.y, entPos.z - selfPos.z);
    return Number.isFinite(d) ? d : fallbackDist;
  };

  const isHostileVisibleFn = options?.isHostileVisible;
  const hostiles = scanNearbyHostiles(bot, { maxDistance: scanDistance, includeCreepers: true })
    .map((h) => ({
      ...h,
      rawDistance: lookupRawDistance(h.handle, h.distance),
    }))
    .filter(
      (h) =>
        (h.rawDistance <= requestedDistance ||
          (h.rawDistance <= bossDistance && isBossThreatName(h.name))) &&
        (isHostileVisibleFn === undefined ||
          (options?.targetHandle !== undefined &&
            options?.targetHandle !== null &&
            h.handle === options.targetHandle) ||
          isHostileVisibleFn(h)),
    );

  return evaluateCombatReadiness({
    hp,
    food,
    heldItemName,
    offHandItemName,
    inventoryItems,
    equippedArmorNames: readEquippedArmorNames(bot),
    hostiles,
    maxDistance: requestedDistance,
    ...(options?.bossMaxDistance !== undefined ? { bossMaxDistance: bossDistance } : {}),
    ...(options?.ownerFightingNearby !== undefined
      ? { ownerFightingNearby: options.ownerFightingNearby }
      : {}),
    ...(options?.ownerDistance !== undefined ? { ownerDistance: options.ownerDistance } : {}),
    ...(options?.ownerPosition !== undefined ? { ownerPosition: options.ownerPosition } : {}),
    ...(options?.targetName !== undefined ? { targetName: options.targetName } : {}),
    ...(options?.targetHandle !== undefined ? { targetHandle: options.targetHandle } : {}),
    ...(options?.targetIsCreeper !== undefined ? { targetIsCreeper: options.targetIsCreeper } : {}),
    ...(options?.isTargetWithinRadius !== undefined
      ? { isTargetWithinRadius: options.isTargetWithinRadius }
      : {}),
    ...(options?.rejectBystanderFallback === true ? { rejectBystanderFallback: true } : {}),
    ...(options?.confinedSpace === true ? { confinedSpace: true } : {}),
    ...(options?.ignoreDanger === true ? { ignoreDanger: true } : {}),
  });
}
