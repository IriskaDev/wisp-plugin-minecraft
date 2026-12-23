/**
 * Minecraft 战术源码持久化仓库与极简基线定义（`TacticStore`）。
 *
 * 目录布局：`<dataDir>/entities/<entityId>/mc-tactics/<slot>/<expId>.json`。
 * 基线极简原则：
 *   - `combat_engage` 基线仅提供 `naive_charge`（装备最好武器直追硬砍）与 `flee`（空手时远离）；
 *   - `encounter_reaction` 基线仅标注委派给默认 `step-back` 物理反射；
 *   - 不预写苦力怕风筝、举盾格挡或地形走位等任何高阶经验脚本，所有真本事交由实体经 10 场试跑自行长出来。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { normalizeTacticMatcher } from './tactic-router.js';
import {
  COMBAT_TACTIC_SLOTS,
  MC_DEFAULT_MIN_TRIALS,
  MC_REFLECTION_DOMAIN,
  computeMatcherSpecificity,
  type CombatTacticSlot,
  type TacticMatcher,
  type TacticRecord,
  type TacticRouterConfig,
  type TacticRouterRule,
  type TacticStatus,
} from './types.js';

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,96}$/;

export const BASELINE_ENGAGE_CHARGE_ID = 'baseline_naive_charge' as const;
export const BASELINE_ENGAGE_FLEE_ID = 'baseline_flee' as const;
export const BASELINE_ASSIST_DEFAULT_ID = 'baseline_assist_default' as const;
export const BASELINE_ENCOUNTER_STEP_BACK_ID = 'baseline_step_back' as const;

export const BASELINE_NAIVE_CHARGE_CODE = `
export async function engage(api, params) {
  const maxDist = Math.max(4, Math.min(32, Number(params?.maxDistance ?? 24) || 24));
  const rawTarget = String(params?.targetName ?? '').trim().toLowerCase();
  const minHp = Number(params?.minHp ?? 0) || 0;
  let lastAtk = 0;

  // 自动切手上最顺手武器（无复杂风筝/举盾逻辑）
  if (typeof api.sense?.inventory === 'function' && typeof api.actions?.equip === 'function') {
    const inv = await api.sense.inventory({});
    const weapons = [
      'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'wooden_sword', 'golden_sword',
      'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe',
    ];
    const owned = new Set((inv?.items ?? []).filter((x) => (x?.count ?? 0) > 0).map((x) => String(x.name).toLowerCase()));
    const held = String(inv?.heldItemName ?? '').toLowerCase();
    for (const w of weapons) {
      if (held === w) break;
      if (owned.has(w)) {
        await api.actions.equip({ itemName: w, destination: 'hand' });
        break;
      }
    }
  }

  for (let round = 0; round < 18 && !api.aborted; round += 1) {
    const snap = await api.sense.combatSnapshot({ maxDistance: maxDist, ...(rawTarget ? { targetName: rawTarget } : {}) });
    if (api.aborted) break;
    if (minHp > 0 && snap.self.health <= minHp) {
      return { ok: false, outcome: 'failure', reason: 'low_health_retreat', hp: snap.self.health };
    }
    const target = snap.enemies.find((e) => e.name !== 'end_crystal');
    if (!target) {
      return { ok: true, outcome: 'success', cleared: true };
    }
    if (target.distance > 3.1) {
      await api.actions.follow({ handle: target.handle, distance: 2.2, timeoutMs: 2200 });
    } else {
      const elapsed = lastAtk > 0 ? Date.now() - lastAtk : 700;
      if (elapsed < 625) {
        await api.sleep(Math.min(625 - elapsed, 400));
      }
      if (api.aborted) break;
      await api.actions.meleeAttack({
        handle: target.handle,
        minHp,
        sprintReset: false,
      });
      lastAtk = Date.now();
    }
    await api.sleep(100);
  }
  return { ok: true, outcome: 'partial' };
}
`.trim();

export const BASELINE_FLEE_CODE = `
export async function engage(api, params) {
  const maxDist = Math.max(4, Math.min(32, Number(params?.maxDistance ?? 24) || 24));
  const rawTarget = String(params?.targetName ?? '').trim().toLowerCase();
  for (let round = 0; round < 6 && !api.aborted; round += 1) {
    const snap = await api.sense.combatSnapshot({ maxDistance: maxDist, ...(rawTarget ? { targetName: rawTarget } : {}) });
    if (api.aborted) break;
    const target = snap.enemies[0];
    if (!target || target.distance >= 12) {
      return { ok: true, outcome: 'success', fled: true };
    }
    await api.actions.sprintJumpBack({ handle: target.handle, durationMs: 500 });
    await api.sleep(80);
  }
  return { ok: true, outcome: 'partial', fled: false };
}
`.trim();

export const BASELINE_STEP_BACK_CODE = `
export async function react(api, snapshot) {
  const target = snapshot?.enemies?.[0];
  if (!target) return { ok: true, outcome: 'success' };
  return await api.actions.sprintJumpBack({ handle: target.handle, durationMs: 320 });
}
`.trim();

export const BASELINE_ASSIST_DEFAULT_CODE = `
export async function assist(api, params) {
  return await api.actions.combatAssist({
    maxDurationMs: params?.maxDurationMs ?? 8000,
    ...(params?.ownerName ? { ownerName: params.ownerName } : {}),
  });
}
`.trim();

export function createBuiltinBaselineTactics(nowMs = 0): readonly TacticRecord[] {
  const specs: Array<{
    expId: string;
    slot: CombatTacticSlot;
    name: string;
    summary: string;
    matcher: TacticMatcher;
    rationale: string;
    code: string;
  }> = [
    {
      expId: BASELINE_ENGAGE_CHARGE_ID,
      slot: 'combat_engage',
      name: '默认基线：直接冲上去近战',
      summary: '未配置主动迎敌脚本时，切手上最好近战武器靠近正面平A迎敌。',
      matcher: {},
      rationale: '未习得针对性战术前的极简近战基线（直走近身平A）。',
      code: BASELINE_NAIVE_CHARGE_CODE,
    },
    {
      expId: BASELINE_ENGAGE_FLEE_ID,
      slot: 'combat_engage',
      name: '默认基线：空手/撤退拉距',
      summary: '空手或显式撤退时向后疾跑跳跃拉开安全距离。',
      matcher: { weaponTier: 'unarmed' },
      rationale: '手无寸铁遇敌或主动撤退时的极简脱离基线。',
      code: BASELINE_FLEE_CODE,
    },
    {
      expId: BASELINE_ASSIST_DEFAULT_ID,
      slot: 'combat_assist',
      name: '默认基线：常规自卫与护主反击',
      summary: '未配置自卫反击脚本时，按默认近身反击/举盾与低血避让护主。',
      matcher: {},
      rationale: '闲暇、护卫（guard）与日常伴随触发受击或护主时的安全默认闭环。',
      code: BASELINE_ASSIST_DEFAULT_CODE,
    },
    {
      expId: BASELINE_ENCOUNTER_STEP_BACK_ID,
      slot: 'encounter_reaction',
      name: '默认基线：遇袭退步拉开',
      summary: '未配置遇怪第一反应脚本时，受击或遇近敌瞬间向后退步拉开距离。',
      matcher: {},
      rationale: '未习得专门遇怪反应前的默认后退保护。',
      code: BASELINE_STEP_BACK_CODE,
    },
  ];

  return specs.map((s) => ({
    expId: s.expId,
    domain: MC_REFLECTION_DOMAIN,
    slot: s.slot,
    name: s.name,
    summary: s.summary,
    version: 1,
    matcher: s.matcher,
    specificity: computeMatcherSpecificity(s.matcher),
    status: 'baseline',
    rationale: s.rationale,
    code: s.code,
    minTrials: MC_DEFAULT_MIN_TRIALS,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  }));
}

function assertSafeIdentifier(val: string, label: string): string {
  const clean = val.trim();
  if (!SAFE_ID_RE.test(clean) || clean === '.' || clean === '..') {
    throw new Error(`Invalid ${label}: "${val}"`);
  }
  return clean;
}

export class TacticStore {
  readonly #baseDir: string;

  constructor(dataDir: string) {
    this.#baseDir = resolve(dataDir, 'entities');
  }

  #entityRoot(entityId: string): string {
    const eid = assertSafeIdentifier(entityId, 'entityId');
    const dir = resolve(this.#baseDir, eid, 'mc-tactics');
    const prefix = this.#baseDir.endsWith(sep) ? this.#baseDir : `${this.#baseDir}${sep}`;
    if (!dir.startsWith(prefix)) {
      throw new Error(`Path traversal blocked for entityId "${entityId}"`);
    }
    return dir;
  }

  #recordPath(entityId: string, slot: CombatTacticSlot, expId: string): string {
    const id = assertSafeIdentifier(expId, 'expId');
    return join(this.#entityRoot(entityId), slot, `${id}.json`);
  }

  async save(entityId: string, record: TacticRecord): Promise<TacticRecord> {
    const targetPath = this.#recordPath(entityId, record.slot, record.expId);
    await mkdir(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      await rename(tmpPath, targetPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
    return record;
  }

  async get(entityId: string, slot: CombatTacticSlot, expId: string): Promise<TacticRecord | null> {
    const p = this.#recordPath(entityId, slot, expId);
    try {
      const raw = await readFile(p, 'utf8');
      const parsed = JSON.parse(raw) as TacticRecord;
      if (!parsed || typeof parsed.expId !== 'string' || typeof parsed.code !== 'string') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async findByExpId(entityId: string, expId: string): Promise<TacticRecord | null> {
    for (const s of COMBAT_TACTIC_SLOTS) {
      const hit = await this.get(entityId, s, expId);
      if (hit !== null) return hit;
    }
    return createBuiltinBaselineTactics().find((b) => b.expId === expId) ?? null;
  }

  async updateStatus(
    entityId: string,
    expId: string,
    status: TacticStatus,
    nowMs = Date.now(),
  ): Promise<TacticRecord | null> {
    const rec = await this.findByExpId(entityId, expId);
    if (!rec) return null;
    if (rec.status === 'baseline' && (expId.startsWith('baseline_'))) {
      return rec;
    }
    const updated: TacticRecord = {
      ...rec,
      status,
      updatedAtMs: nowMs,
    };
    return await this.save(entityId, updated);
  }

  async list(entityId: string, slot?: CombatTacticSlot): Promise<readonly TacticRecord[]> {
    const root = this.#entityRoot(entityId);
    const slotsToRead: readonly CombatTacticSlot[] = slot
      ? [slot]
      : [...COMBAT_TACTIC_SLOTS];
    const customMap = new Map<string, TacticRecord>();

    for (const s of slotsToRead) {
      const slotDir = join(root, s);
      let files: string[] = [];
      try {
        files = await readdir(slotDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const raw = await readFile(join(slotDir, file), 'utf8');
          const parsed = JSON.parse(raw) as TacticRecord;
          if (parsed && typeof parsed.expId === 'string' && typeof parsed.code === 'string') {
            customMap.set(parsed.expId, parsed);
          }
        } catch {
          /* ignore malformed entry */
        }
      }
    }

    const baselines = createBuiltinBaselineTactics().filter(
      (b) => (!slot || b.slot === slot) && !customMap.has(b.expId),
    );
    return [...customMap.values(), ...baselines].sort((a, b) => b.specificity - a.specificity);
  }

  #routerPath(entityId: string): string {
    return join(this.#entityRoot(entityId), 'router.json');
  }

  async loadRouter(entityId: string): Promise<TacticRouterConfig> {
    const p = this.#routerPath(entityId);
    const empty: TacticRouterConfig = {
      version: 1,
      routes: {
        combat_engage: [],
        combat_assist: [],
        encounter_reaction: [],
      },
      suppressedAutoTacticIds: [],
      updatedAtMs: 0,
    };
    try {
      const raw = await readFile(p, 'utf8');
      const parsed = JSON.parse(raw) as Partial<TacticRouterConfig> | null;
      if (!parsed || typeof parsed !== 'object' || !parsed.routes || typeof parsed.routes !== 'object') {
        return empty;
      }
      const routesRecord = parsed.routes as Partial<Record<CombatTacticSlot, readonly unknown[]>>;
      const sanitizeRules = (slot: CombatTacticSlot, rawList: unknown): readonly TacticRouterRule[] => {
        if (!Array.isArray(rawList)) return [];
        const clean: TacticRouterRule[] = [];
        for (const item of rawList) {
          if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
          const obj = item as Record<string, unknown>;
          const ruleId = typeof obj['ruleId'] === 'string' ? obj['ruleId'].trim() : '';
          const tacticId = typeof obj['tacticId'] === 'string' ? obj['tacticId'].trim() : '';
          if (ruleId === '' || tacticId === '') continue;
          const matcher = normalizeTacticMatcher(obj['matcher'] as TacticMatcher | undefined);
          const specificity = computeMatcherSpecificity(matcher);
          const updatedAtMs =
            typeof obj['updatedAtMs'] === 'number' && Number.isFinite(obj['updatedAtMs'])
              ? obj['updatedAtMs']
              : 0;
          const source: 'partner' | 'auto_trial' =
            obj['source'] === 'auto_trial' ? 'auto_trial' : 'partner';
          clean.push({
            ruleId,
            slot,
            matcher,
            tacticId,
            specificity,
            updatedAtMs,
            source,
          });
        }
        return clean;
      };
      const rawSuppressed = (parsed as { suppressedAutoTacticIds?: unknown }).suppressedAutoTacticIds;
      const suppressedAutoTacticIds = Array.isArray(rawSuppressed)
        ? [
            ...new Set(
              rawSuppressed
                .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
                .map((x) => x.trim()),
            ),
          ]
        : [];
      return {
        version: 1,
        routes: {
          combat_engage: sanitizeRules('combat_engage', routesRecord.combat_engage),
          combat_assist: sanitizeRules('combat_assist', routesRecord.combat_assist),
          encounter_reaction: sanitizeRules('encounter_reaction', routesRecord.encounter_reaction),
        },
        suppressedAutoTacticIds,
        updatedAtMs: typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs) ? parsed.updatedAtMs : 0,
      };
    } catch {
      return empty;
    }
  }

  async saveRouter(entityId: string, config: TacticRouterConfig): Promise<TacticRouterConfig> {
    const targetPath = this.#routerPath(entityId);
    await mkdir(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      await rename(tmpPath, targetPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
    return config;
  }
}
