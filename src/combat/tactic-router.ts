/**
 * 确定性 L3 → L2 → L1 → L0 战术路由器与战中组合变化检测。
 *
 * 优先级：
 *   1. 严格排除 `retired` 与 `crashed`；
 *   2. 对匹配当前实时上下文（怪物组合/人数/射程/引爆/地形/盾牌/武器/触发方式）的候选，
 *      严格按 specificity 降序（L3 → L2 → L1 → L0，更具体战术优先），同层内按状态 `testing` (3) > `proven` (2) > `baseline` (1)、版本号降序；
 *   3. 不设低血量“防翻车保姆式接管”：正处于 `testing` 的策略会真实跑完试跑。
 */

import type {
  CombatSnapshot,
  CombatTacticContext,
  CombatTacticSlot,
  EncounterTriggerKind,
  TacticMatcher,
  TacticRecord,
  TacticRouterRule,
} from './types.js';
import { computeMatcherSpecificity, groupEntityTypesByFamily } from './types.js';

function statusPriority(status: TacticRecord['status']): number {
  switch (status) {
    case 'testing':
      return 3;
    case 'proven':
      return 2;
    case 'baseline':
      return 1;
    default:
      return -1;
  }
}

export function extractMatchFeaturesFromSnapshot(
  snapshot: CombatSnapshot,
  triggerKind?: EncounterTriggerKind,
): {
  readonly enemyTypes: ReadonlySet<string>;
  readonly countTier: CombatSnapshot['composition']['countTier'];
  readonly hasRanged: boolean;
  readonly hasExplosive: boolean;
  readonly isEnclosed: boolean;
  readonly hasShield: boolean;
  readonly weaponTier: CombatSnapshot['self']['weaponTier'];
  readonly triggerKind: EncounterTriggerKind | undefined;
} {
  return {
    enemyTypes: new Set(snapshot.composition.types.map((t) => t.toLowerCase())),
    countTier: snapshot.composition.countTier,
    hasRanged: snapshot.composition.hasRanged,
    hasExplosive: snapshot.composition.hasExplosive,
    isEnclosed: snapshot.terrain.isEnclosed,
    hasShield: snapshot.self.hasShield,
    weaponTier: snapshot.self.weaponTier,
    triggerKind,
  };
}

export function matchesTacticContext(matcher: TacticMatcher, ctx: CombatTacticContext): boolean {
  const feat = extractMatchFeaturesFromSnapshot(ctx.snapshot, ctx.triggerKind);

  if (Array.isArray(matcher.entityTypes) && matcher.entityTypes.length > 0) {
    if (matcher.countTier === 'single' && matcher.entityTypes.length > 1) {
      const anyMatch = matcher.entityTypes.some((reqType) => {
        const clean = reqType.trim().toLowerCase();
        return clean !== '' && feat.enemyTypes.has(clean);
      });
      if (!anyMatch) return false;
    } else {
      const familyGroups = groupEntityTypesByFamily(matcher.entityTypes);
      for (const members of familyGroups.values()) {
        if (!members.some((m) => feat.enemyTypes.has(m))) {
          return false;
        }
      }
    }
  }

  if (matcher.countTier !== undefined && matcher.countTier !== feat.countTier) {
    return false;
  }
  if (matcher.hasRanged !== undefined && matcher.hasRanged !== feat.hasRanged) {
    return false;
  }
  if (matcher.hasExplosive !== undefined && matcher.hasExplosive !== feat.hasExplosive) {
    return false;
  }
  if (matcher.isEnclosed !== undefined && matcher.isEnclosed !== feat.isEnclosed) {
    return false;
  }
  if (matcher.hasShield !== undefined && matcher.hasShield !== feat.hasShield) {
    return false;
  }
  if (matcher.weaponTier !== undefined && matcher.weaponTier !== feat.weaponTier) {
    return false;
  }
  if (matcher.triggerKind !== undefined && matcher.triggerKind !== feat.triggerKind) {
    return false;
  }

  return true;
}

export function selectTacticForContext(
  candidates: readonly TacticRecord[],
  ctx: CombatTacticContext,
): TacticRecord | null {
  const matched = candidates
    .filter((c) => statusPriority(c.status) > 0 && matchesTacticContext(c.matcher, ctx))
    .map((c) => ({
      record: c,
      statusPrio: statusPriority(c.status),
      spec: Math.max(c.specificity, computeMatcherSpecificity(c.matcher)),
    }));

  if (matched.length === 0) return null;

  matched.sort(
    (a, b) =>
      b.spec - a.spec ||
      b.statusPrio - a.statusPrio ||
      b.record.version - a.record.version ||
      b.record.updatedAtMs - a.record.updatedAtMs,
  );

  return matched[0]!.record;
}

/** 归一化外部工具参数传入的 TacticMatcher 对象。 */
export function normalizeTacticMatcher(raw: unknown): TacticMatcher {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const entityTypes = Array.isArray(obj['entityTypes'])
    ? obj['entityTypes']
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        .map((x) => x.trim().toLowerCase())
    : undefined;
  const countTier =
    obj['countTier'] === 'single' || obj['countTier'] === 'pair' || obj['countTier'] === 'pack'
      ? obj['countTier']
      : undefined;
  const weaponTier =
    obj['weaponTier'] === 'unarmed' || obj['weaponTier'] === 'melee' || obj['weaponTier'] === 'ranged'
      ? obj['weaponTier']
      : undefined;
  const triggerKind =
    obj['triggerKind'] === 'nearby' || obj['triggerKind'] === 'damaged' || obj['triggerKind'] === 'creeper_fuse'
      ? obj['triggerKind']
      : undefined;
  return {
    ...(entityTypes !== undefined ? { entityTypes } : {}),
    ...(countTier !== undefined ? { countTier } : {}),
    ...(typeof obj['hasRanged'] === 'boolean' ? { hasRanged: obj['hasRanged'] } : {}),
    ...(typeof obj['hasExplosive'] === 'boolean' ? { hasExplosive: obj['hasExplosive'] } : {}),
    ...(typeof obj['isEnclosed'] === 'boolean' ? { isEnclosed: obj['isEnclosed'] } : {}),
    ...(typeof obj['hasShield'] === 'boolean' ? { hasShield: obj['hasShield'] } : {}),
    ...(weaponTier !== undefined ? { weaponTier } : {}),
    ...(triggerKind !== undefined ? { triggerKind } : {}),
  };
}

/** 规范化 TacticMatcher 序列化键，用于同条件规则覆盖去重。 */
export function canonicalMatcherKey(matcher: TacticMatcher): string {
  const norm: Record<string, unknown> = {};
  if (Array.isArray(matcher.entityTypes) && matcher.entityTypes.length > 0) {
    const clean = [
      ...new Set(matcher.entityTypes.map((s) => s.trim().toLowerCase()).filter(Boolean)),
    ].sort();
    if (clean.length > 0) norm['entityTypes'] = clean;
  }
  if (matcher.countTier !== undefined) norm['countTier'] = matcher.countTier;
  if (matcher.hasRanged !== undefined) norm['hasRanged'] = matcher.hasRanged;
  if (matcher.hasExplosive !== undefined) norm['hasExplosive'] = matcher.hasExplosive;
  if (matcher.isEnclosed !== undefined) norm['isEnclosed'] = matcher.isEnclosed;
  if (matcher.hasShield !== undefined) norm['hasShield'] = matcher.hasShield;
  if (matcher.weaponTier !== undefined) norm['weaponTier'] = matcher.weaponTier;
  if (matcher.triggerKind !== undefined) norm['triggerKind'] = matcher.triggerKind;
  const sortedKeys = Object.keys(norm).sort();
  const out: Record<string, unknown> = {};
  for (const k of sortedKeys) out[k] = norm[k];
  return JSON.stringify(out);
}

/**
 * 伙伴自主路由匹配（无 testing > proven 强制劫持、无 10 场门槛锁）：
 *   1. 只匹配当前槽位与当前上下文，且排除 retired / crashed 战术；
 *   2. 严格按规则 specificity 降序（L3 → L2 → L1 → L0）→ 最新设定时间 updatedAtMs 降序；
 *   3. 没有任何伙伴挂载规则命中时返回 `null`，由调用方安全 fallback 到对应槽位默认逻辑。
 */
export function resolvePartnerRoute(
  slot: CombatTacticSlot,
  rules: readonly TacticRouterRule[],
  tacticsById: ReadonlyMap<string, TacticRecord>,
  ctx: CombatTacticContext,
): { readonly rule: TacticRouterRule; readonly tactic: TacticRecord } | null {
  const candidates: Array<{
    readonly rule: TacticRouterRule;
    readonly tactic: TacticRecord;
    readonly spec: number;
  }> = [];

  for (const rule of rules) {
    if (rule.slot !== slot) continue;
    const tactic = tacticsById.get(rule.tacticId);
    if (!tactic || tactic.slot !== slot) continue;
    if (tactic.status === 'retired' || tactic.status === 'crashed') continue;
    if (!matchesTacticContext(rule.matcher, ctx)) continue;
    const spec = Math.max(rule.specificity, computeMatcherSpecificity(rule.matcher));
    candidates.push({ rule, tactic, spec });
  }

  if (candidates.length === 0) return null;
  const partnerPrio = (r: TacticRouterRule): number => (r.source === 'auto_trial' ? 0 : 1);
  candidates.sort(
    (a, b) =>
      b.spec - a.spec ||
      partnerPrio(b.rule) - partnerPrio(a.rule) ||
      b.rule.updatedAtMs - a.rule.updatedAtMs ||
      (a.rule.ruleId < b.rule.ruleId ? 1 : a.rule.ruleId > b.rule.ruleId ? -1 : 0),
  );
  const top = candidates[0]!;
  return { rule: top.rule, tactic: top.tactic };
}

/** 战中敌人组合签名（供长耗时接敌过程中检测半路加怪或转入群战，即时触发重选）。 */
export function buildCompositionSignature(snapshot: CombatSnapshot): string {
  const c = snapshot.composition;
  return `${c.foeKey}|${c.countTier}|${c.hasRanged ? 'R' : '-'}|${c.hasExplosive ? 'E' : '-'}`;
}
