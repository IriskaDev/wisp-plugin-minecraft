/**
 * Minecraft 战术反思演化系统的核心领域类型与匹配规则（Phase 2）。
 *
 * 严格隔离契约：
 *   - `MC_REFLECTION_DOMAIN = 'game:minecraft'` 与内核 `@wisp/plugin-api` 对接；
 *   - 三大可演化战术槽位：`combat_engage`、`combat_assist` 与 `encounter_reaction`；
 *   - 所有结构均可 JSON 序列化，供 Worker 沙箱与 `ctx.reflection` 账本安全传输。
 */

import type { Json } from '../primitives/types.js';

export const MC_REFLECTION_DOMAIN = 'game:minecraft' as const;
export const MC_DEFAULT_MIN_TRIALS = 10 as const;

export const COMBAT_TACTIC_SLOTS = [
  'combat_engage',
  'combat_assist',
  'encounter_reaction',
] as const;

export type CombatTacticSlot = (typeof COMBAT_TACTIC_SLOTS)[number];

export type EnemyRole = 'melee' | 'ranged' | 'explosive' | 'aerial' | 'boss' | 'other';
export type CountTier = 'single' | 'pair' | 'pack';
export type WeaponTierCategory = 'unarmed' | 'melee' | 'ranged';
export type EncounterTriggerKind = 'nearby' | 'damaged' | 'creeper_fuse';

/**
 * 战术匹配器（L3 → L2 → L1 → L0 特异度逐级降维）。
 */
export interface TacticMatcher {
  readonly entityTypes?: readonly string[];
  readonly countTier?: CountTier;
  readonly hasRanged?: boolean;
  readonly hasExplosive?: boolean;
  readonly isEnclosed?: boolean;
  readonly hasShield?: boolean;
  readonly weaponTier?: WeaponTierCategory;
  readonly triggerKind?: EncounterTriggerKind;
}

export interface Vec3Plain {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface CombatEnemyView {
  readonly handle: string;
  readonly name: string;
  readonly role: EnemyRole;
  readonly position: Vec3Plain;
  readonly distance: number;
  readonly horizontalDistance: number;
  readonly dy: number;
  readonly bearingRad: number;
  readonly relativeAngleRad: number;
  readonly velocity: Vec3Plain;
  readonly speed: number;
  readonly closingSpeed: number;
  readonly yaw: number | null;
  readonly pitch: number | null;
  readonly facingSelfDot: number | null;
  readonly facingSelf: boolean;
  readonly hasLineOfSight: boolean;
  readonly heldItem: string | null;
  readonly isDrawingBow: boolean;
  readonly handActiveMs: number;
  readonly isIgnited: boolean;
  readonly fuseElapsedMs: number;
  readonly fuseRemainingEstMs: number | null;
  readonly lastSwingMsAgo: number | null;
  readonly lastHurtMsAgo: number | null;
  readonly onGround: boolean | null;
  readonly inWater: boolean | null;
  readonly health: number | null;
}

export interface IncomingProjectileView {
  readonly id: string;
  readonly kind: string;
  readonly position: Vec3Plain;
  readonly velocity: Vec3Plain;
  readonly speed: number;
  readonly distance: number;
  readonly headingToSelfDot: number;
  readonly etaMs: number | null;
  readonly lateralDodgeDir: { readonly x: number; readonly z: number } | null;
}

export interface EscapeBearing {
  readonly angleRad: number;
  readonly angleDeg: number;
  readonly dirX: number;
  readonly dirZ: number;
  readonly targetPos: Vec3Plain;
  readonly score: number;
  readonly dropDepth: number;
  readonly hasHazard: boolean;
}

export interface CoverSpot {
  readonly blockPos: Vec3Plain;
  readonly standPos: Vec3Plain;
  readonly distance: number;
  readonly coverFromHandle: string;
}

export interface CombatTerrainView {
  readonly isEnclosed: boolean;
  readonly overheadClearance: number;
  readonly flankBearings: {
    readonly leftClear: boolean;
    readonly rightClear: boolean;
    readonly leftPos: Vec3Plain | null;
    readonly rightPos: Vec3Plain | null;
  };
  readonly openEscapeBearings: readonly EscapeBearing[];
  readonly nearestCover: CoverSpot | null;
}

export interface CombatMicroEvent {
  readonly ts: number;
  readonly kind: 'swing' | 'hurt' | 'fuse_ignite' | 'bow_draw';
  readonly handle: string;
  readonly name: string;
  readonly ageMs: number;
}

export interface CombatSelfView {
  readonly position: Vec3Plain;
  readonly velocity: Vec3Plain;
  readonly yaw: number;
  readonly pitch: number;
  readonly health: number;
  readonly maxHealth: number;
  readonly food: number;
  readonly onGround: boolean;
  readonly inWater: boolean;
  readonly sprinting: boolean;
  readonly sneaking: boolean;
  readonly heldItem: string | null;
  readonly offHandItem: string | null;
  readonly hasShield: boolean;
  readonly shieldRaised: boolean;
  readonly attackCooldownRemainingMs: number;
  readonly hasBow: boolean;
  readonly arrowCount: number;
  readonly weaponTier: WeaponTierCategory;
  readonly armorScore: number;
}

export interface CombatCompositionView {
  readonly foeKey: string;
  readonly types: readonly string[];
  readonly count: number;
  readonly countTier: CountTier;
  readonly hasRanged: boolean;
  readonly hasExplosive: boolean;
  readonly hasMelee: boolean;
}

export interface CombatSnapshot {
  readonly observedAtMs: number;
  readonly self: CombatSelfView;
  readonly enemies: readonly CombatEnemyView[];
  readonly composition: CombatCompositionView;
  readonly projectiles: readonly IncomingProjectileView[];
  readonly terrain: CombatTerrainView;
  readonly recentEvents: readonly CombatMicroEvent[];
}

export interface CombatTacticContext {
  readonly snapshot: CombatSnapshot;
  readonly triggerKind?: EncounterTriggerKind;
}

export type TacticStatus = 'baseline' | 'testing' | 'proven' | 'retired' | 'crashed';

export interface TacticRecord {
  readonly expId: string;
  readonly domain: typeof MC_REFLECTION_DOMAIN;
  readonly slot: CombatTacticSlot;
  readonly name: string;
  readonly summary?: string;
  readonly version: number;
  readonly matcher: TacticMatcher;
  readonly specificity: number;
  readonly status: TacticStatus;
  readonly rationale: string;
  readonly code: string;
  readonly minTrials: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface TacticRouterRule {
  readonly ruleId: string;
  readonly slot: CombatTacticSlot;
  readonly matcher: TacticMatcher;
  readonly tacticId: string;
  readonly specificity: number;
  readonly updatedAtMs: number;
  readonly source?: 'partner' | 'auto_trial';
}

export interface TacticRouterConfig {
  readonly version: 1;
  readonly routes: Readonly<Record<CombatTacticSlot, readonly TacticRouterRule[]>>;
  readonly suppressedAutoTacticIds?: readonly string[];
  readonly updatedAtMs: number;
}

export interface PartnerTacticStats {
  readonly trials: number;
  readonly winRate: number;
  readonly deathRate: number;
  readonly crashes: number;
  readonly avgDamageTaken: number;
}

export interface PartnerTacticLibraryItem {
  readonly tacticId: string;
  readonly slot: CombatTacticSlot;
  readonly name: string;
  readonly summary: string;
  readonly suggestedMatcher: TacticMatcher;
  readonly specificity: number;
  readonly availability: 'ready' | 'needs_fix' | 'retired';
  readonly version: number;
  readonly stats: PartnerTacticStats;
  readonly updatedAtMs: number;
}

export interface McTacticListResult {
  readonly ok: true;
  readonly routesBySlot: Readonly<
    Record<
      CombatTacticSlot,
      readonly {
        readonly ruleId: string;
        readonly tacticId: string;
        readonly tacticName: string;
        readonly matcher: TacticMatcher;
        readonly specificity: number;
        readonly updatedAtMs: number;
        readonly source: 'partner' | 'auto_trial';
      }[]
    >
  >;
  readonly defaultFallbacks: Readonly<Record<CombatTacticSlot, string>>;
  readonly library: readonly PartnerTacticLibraryItem[];
}

export interface SmokeScenarioResult {
  readonly scenario: string;
  readonly ok: boolean;
  readonly status: string;
  readonly durationMs: number;
  readonly rpcCount: number;
  readonly error?: string;
}

export interface SmokeTestReport {
  readonly ok: boolean;
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
  readonly scenarios: readonly SmokeScenarioResult[];
}

export interface CombatTrialScorecard {
  readonly expId: string;
  readonly slot: CombatTacticSlot;
  readonly context: Readonly<Record<string, Json>>;
  readonly outcome: 'success' | 'partial' | 'failure' | 'died' | 'timeout' | 'crashed';
  readonly metrics: {
    readonly damageTaken: number;
    readonly hpDelta: number;
    readonly durationMs: number;
    readonly kills: number;
    readonly hitsLanded: number;
  };
  readonly timelineText: string;
}

export const MOB_MATCHER_FAMILY_GROUPS: Readonly<Record<string, string>> = {
  zombie: 'family:zombie',
  husk: 'family:zombie',
  drowned: 'family:zombie',
  zombie_villager: 'family:zombie',
  skeleton: 'family:ranged_humanoid',
  stray: 'family:ranged_humanoid',
  bogged: 'family:ranged_humanoid',
  pillager: 'family:ranged_humanoid',
  spider: 'family:spider',
  cave_spider: 'family:spider',
};

export function getMobMatcherFamily(entityType: string): string {
  const clean = entityType.trim().toLowerCase();
  return MOB_MATCHER_FAMILY_GROUPS[clean] ?? clean;
}

export function groupEntityTypesByFamily(
  entityTypes: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const unique = [
    ...new Set(entityTypes.map((s) => s.trim().toLowerCase()).filter(Boolean)),
  ];
  const groups = new Map<string, string[]>();
  for (const name of unique) {
    const fam = getMobMatcherFamily(name);
    const list = groups.get(fam);
    if (list) {
      list.push(name);
    } else {
      groups.set(fam, [name]);
    }
  }
  return groups;
}

/**
 * 计算 Matcher 特异度评分，用于确定性 L3 → L2 → L1 → L0 路由排序：
 *   - L3 (>= 300): `entityTypes` 与 `countTier` / `isEnclosed` / `triggerKind` / 组合多怪联合匹配
 *   - L2 (>= 100): 单一 `entityTypes` 或武器/威胁原型 (`hasRanged` / `hasExplosive`)
 *   - L1 (>= 10):  群体数量/环境/自身装备等粗粒度特征 (`countTier` / `isEnclosed` / `hasShield` / `weaponTier` / `triggerKind`)
 *   - L0 (0):      空通配 `{}`
 */
export function computeMatcherSpecificity(matcher: TacticMatcher): number {
  const cleanTypes = Array.isArray(matcher.entityTypes)
    ? [...new Set(matcher.entityTypes.map((s) => s.trim().toLowerCase()).filter(Boolean))]
    : [];
  const rawUniqueCount = cleanTypes.length;
  const familyCount = groupEntityTypesByFamily(cleanTypes).size;
  const variantDiscount = Math.min(10, Math.max(0, rawUniqueCount - familyCount));
  const hasArchetype = matcher.hasRanged !== undefined || matcher.hasExplosive !== undefined;
  const contextFlags =
    (matcher.countTier !== undefined ? 1 : 0) +
    (matcher.isEnclosed !== undefined ? 1 : 0) +
    (matcher.hasShield !== undefined ? 1 : 0) +
    (matcher.weaponTier !== undefined ? 1 : 0) +
    (matcher.triggerKind !== undefined ? 1 : 0);

  let score = 0;
  if (familyCount >= 2 || (familyCount === 1 && (contextFlags > 0 || hasArchetype))) {
    score = 300 + familyCount * 20 + contextFlags * 15 + (hasArchetype ? 10 : 0) - variantDiscount;
  } else if (familyCount === 1) {
    score = 120 - variantDiscount;
  } else if (hasArchetype) {
    score = 100 + contextFlags * 10;
  } else if (contextFlags > 0) {
    score = 10 * contextFlags;
  }
  return score;
}
