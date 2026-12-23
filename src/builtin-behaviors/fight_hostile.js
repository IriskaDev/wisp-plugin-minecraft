export const meta = {
  name: 'fight_hostile',
  description: '主动迎击附近敌对生物（支持动态接敌战术演化；默认基线为换武器直接迎战或空手拉距）。',
  params: {
    targetName: {
      type: 'string',
      default: '',
      description: '可选：限定目标敌对生物名称（如 zombie / skeleton / spider / creeper）',
    },
    maxDistance: {
      type: 'number',
      default: 24,
      description: '索敌与追击最大半径（格，4–32，默认 24）',
    },
    minHp: {
      type: 'number',
      default: 0,
      description: '可选：低于等于该血量则自动撤退（默认 0 表示不限制）',
    },
    collectDrops: {
      type: 'boolean',
      default: true,
      description: '击杀后是否顺手拾取地面战利品',
    },
    mode: {
      type: 'string',
      default: '',
      description: '可选：传入 flee 时执行脱离拉距基线',
    },
    tacticId: {
      type: 'string',
      default: '',
      description: '可选：显式指定本次迎敌要用的自定义战术 ID',
    },
  },
};

const WEAPON_PRIORITY = [
  'netherite_sword',
  'diamond_sword',
  'iron_sword',
  'stone_sword',
  'wooden_sword',
  'golden_sword',
  'netherite_axe',
  'diamond_axe',
  'iron_axe',
  'stone_axe',
];

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');

function dist3(a, b) {
  if (!a || !b) return Infinity;
  return Math.hypot((a.x ?? 0) - (b.x ?? 0), (a.y ?? 0) - (b.y ?? 0), (a.z ?? 0) - (b.z ?? 0));
}

async function scanHostiles(api, maxDistance, rawTarget) {
  let list = [];
  if (typeof api.sense?.nearbyHostiles === 'function') {
    const res = await api.sense.nearbyHostiles({ maxDistance, includeCreepers: true });
    if (Array.isArray(res?.hostiles)) list = res.hostiles;
  } else if (typeof api.sense?.observe === 'function') {
    const obs = await api.sense.observe({ radius: Math.min(24, maxDistance) });
    const ents = Array.isArray(obs?.entities) ? obs.entities : [];
    const selfPos = obs?.self?.position ?? null;
    list = ents
      .filter((e) => e && e.category === 'hostileMob' && e.handle)
      .map((e) => ({
        handle: e.handle,
        name: String(e.name ?? '').toLowerCase(),
        position: e.position ?? null,
        distance: typeof e.distance === 'number' ? e.distance : dist3(selfPos, e.position),
      }));
  }
  const filtered = rawTarget !== ''
    ? list.filter((h) => String(h?.name ?? '').toLowerCase() === rawTarget)
    : list;
  return filtered.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
}

async function equipBestWeapon(api) {
  if (typeof api.sense?.inventory !== 'function' || typeof api.actions?.equip !== 'function') return '';
  const inv = await api.sense.inventory({});
  if (!inv?.readable || !Array.isArray(inv.items)) return '';
  const held = String(inv.heldItemName ?? '').toLowerCase();
  const owned = new Set(
    inv.items.filter((it) => it && typeof it.name === 'string' && (it.count ?? 0) > 0).map((it) => it.name.toLowerCase()),
  );
  for (const cand of WEAPON_PRIORITY) {
    if (held === cand) return cand;
    if (owned.has(cand)) {
      const eq = await api.actions.equip({ itemName: cand, destination: 'hand' });
      if (isOk(eq)) return cand;
      break;
    }
  }
  return held;
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const targetName = String(p.targetName ?? p.target ?? p.species ?? p.targetKind ?? '').trim().toLowerCase();
  const maxDistance = Math.max(4, Math.min(32, Math.floor(Number(p.maxDistance ?? p.radius ?? 24) || 24)));
  const minHp = Number.isFinite(Number(p.minHp)) ? Math.max(0, Math.min(18, Number(p.minHp))) : 0;
  const collectDrops = p.collectDrops !== false;
  const mode = String(p.mode ?? '').trim().toLowerCase();
  const tacticId = typeof p.tacticId === 'string' ? p.tacticId.trim() : '';

  // 有运行时战术路由与演化账本时，直接交由 runCombatTactic 走伙伴路由与战绩记账
  if (typeof api.actions?.runCombatTactic === 'function') {
    const res = await api.actions.runCombatTactic({
      targetName,
      maxDistance,
      minHp,
      collectDrops,
      mode,
      ...(tacticId !== '' ? { tacticId } : {}),
    });
    return res;
  }

  // 无 runCombatTactic 的最小测试替身路径：仅保留极简基线（flee / naive_charge）
  if (typeof api.actions?.attackHostile !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'attack_primitive_unavailable' };
  }

  if (minHp > 0 && typeof api.sense?.vitals === 'function') {
    const initVitals = await api.sense.vitals();
    if (typeof initVitals?.health === 'number' && initVitals.health <= minHp) {
      return { ok: false, outcome: 'failure', reason: 'low_health_retreat', attacksIssued: 0 };
    }
  }

  const initial = await scanHostiles(api, maxDistance, targetName);
  if (initial.length === 0) {
    return { ok: false, outcome: 'failure', reason: 'no_hostile_target', detail: '附近视野内未发现可迎击的敌对生物' };
  }

  if (mode === 'flee' && typeof api.actions?.stepBack === 'function') {
    await api.actions.stepBack({ direction: initial[0].position, distance: 6 });
    return { ok: true, outcome: 'success', mode: 'flee' };
  }

  const weapon = await equipBestWeapon(api);
  const cooldownMs = weapon.endsWith('_axe') ? 950 : 625;
  let lastAtkAt = 0;
  let attacksIssued = 0;
  let killed = false;
  let target = initial[0];

  for (let round = 0; round < 16 && !api.aborted; round += 1) {
    const vitals = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null;
    if (minHp > 0 && typeof vitals?.health === 'number' && vitals.health <= minHp) {
      return { ok: attacksIssued > 0, outcome: attacksIssued > 0 ? 'success' : 'failure', reason: 'low_health_retreat', attacksIssued };
    }
    const scan = await scanHostiles(api, Math.min(32, maxDistance + 6), targetName);
    if (api.aborted) break;
    const match = scan.find((h) => h.handle === target.handle) ?? scan[0] ?? null;
    if (!match) {
      if (attacksIssued > 0) killed = true;
      break;
    }
    target = match;
    const dist = typeof target.distance === 'number' ? target.distance : dist3(vitals?.position, target.position);
    if (dist > 3.1 && typeof api.actions?.follow === 'function') {
      await api.actions.follow({ handle: target.handle, distance: 2.3, timeoutMs: 2200 });
      continue;
    }
    if (lastAtkAt > 0 && Date.now() - lastAtkAt < cooldownMs) {
      await api.sleep(Math.min(cooldownMs - (Date.now() - lastAtkAt), 450));
    }
    if (api.aborted) break;
    const atk = await api.actions.attackHostile({ handle: target.handle, minHp, sprintKnockback: false });
    if (isOk(atk)) {
      attacksIssued += 1;
      lastAtkAt = Date.now();
    } else if (String(atk?.reason ?? '') === 'target_not_found' && attacksIssued > 0) {
      killed = true;
      break;
    }
    await api.sleep(100);
  }

  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', attacksIssued };
  return {
    ok: killed || attacksIssued > 0,
    outcome: killed || attacksIssued > 0 ? 'success' : 'failure',
    mode: 'naive_charge',
    targetName: String(target?.name ?? 'hostile'),
    killed,
    attacksIssued,
  };
}
