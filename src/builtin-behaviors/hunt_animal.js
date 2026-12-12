export const meta = {
  name: 'hunt_animal',
  description: '单意图受控追猎附近安全的野外可食动物并可选顺手拾取掉落物（自动跳过深水不可触及的鱼，不自动造熔炉或盲巡）。',
  params: {
    species: {
      type: 'string',
      default: '',
      description: '可选：限定目标物种（如 pig / cow / sheep / chicken / rabbit），留空自动选择最近合规野生动物',
    },
    speciesList: {
      type: 'array',
      description: '可选：允许物种数组',
    },
    maxKills: {
      type: 'number',
      default: 1,
      description: '本次最多猎杀数量（1–64，默认 1）',
    },
    maxDistance: {
      type: 'number',
      default: 40,
      description: '扫描与追猎半径（格，4–64，默认 40）',
    },
    collectDrops: {
      type: 'boolean',
      default: true,
      description: '击杀后是否顺手拾取地面掉落肉类与战利品',
    },
    minHp: {
      type: 'number',
      description: '可选：允许开猎或继续追猎的最低生命值阈值（0–20）',
    },
    creeperSafeDistance: {
      type: 'number',
      description: '可选：与苦力怕保持的安全避让距离（0–24，0 表示忽略避让）',
    },
    hostileSafeDistance: {
      type: 'number',
      description: '可选：与其他敌对生物保持的避让距离（0–24，0 表示忽略避让）',
    },
  },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.huntPassiveFood !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'hunt_primitive_unavailable' };
  }

  const rawSpecies = Array.isArray(p.speciesList) && p.speciesList.length > 0
    ? p.speciesList
    : (typeof p.species === 'string' && p.species.trim() !== '' ? p.species.trim() : null);
  const maxKills = Math.max(1, Math.min(64, Math.floor(Number(p.maxKills ?? 1) || 1)));
  const maxDistance = Math.max(4, Math.min(64, Math.floor(Number(p.maxDistance ?? 40) || 40)));
  const collectDrops = p.collectDrops !== false;
  const minHp = typeof p.minHp === 'number' && Number.isFinite(p.minHp) ? Math.max(0, Math.min(20, p.minHp)) : undefined;
  const creeperSafeDistance = typeof p.creeperSafeDistance === 'number' && Number.isFinite(p.creeperSafeDistance) ? Math.max(0, Math.min(24, p.creeperSafeDistance)) : undefined;
  const hostileSafeDistance = typeof p.hostileSafeDistance === 'number' && Number.isFinite(p.hostileSafeDistance) ? Math.max(0, Math.min(24, p.hostileSafeDistance)) : undefined;

  if (typeof api.sense.scanWildFoodAnimals === 'function') {
    const scan = await api.sense.scanWildFoodAnimals({
      maxDistance,
      ...(rawSpecies ? { species: rawSpecies } : {}),
    });
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    if (!scan || !Array.isArray(scan.animals) || scan.animals.length === 0) {
      const blocked = scan?.blocked || {};
      if (blocked.protectedLivestock > 0) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'protected_livestock',
          detail: '附近可食动物处于围栏或棚屋圈养保护内；若确认仍要执行，带 ignoreDanger: true 调用即可',
        };
      }
      if (blocked.protectedOwnership > 0) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'protected_ownership',
          detail: '附近动物带有名字、拴绳或驯服归属标记；若确认仍要执行，带 ignoreDanger: true 调用即可',
        };
      }
      const onlyDeepWater = Boolean(blocked.unreachableDeepWater && blocked.unreachableDeepWater > 0);
      return {
        ok: false,
        outcome: 'failure',
        reason: onlyDeepWater ? 'unreachable_deep_water' : 'no_huntable_animal',
      };
    }
  }

  const res = await api.actions.huntPassiveFood({
    maxKills,
    maxDistance,
    ...(rawSpecies ? { species: rawSpecies } : {}),
    ...(minHp !== undefined ? { minHp } : {}),
    ...(creeperSafeDistance !== undefined ? { creeperSafeDistance } : {}),
    ...(hostileSafeDistance !== undefined ? { hostileSafeDistance } : {}),
  });
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };

  const killedCount = typeof res?.killedCount === 'number' ? res.killedCount : 0;
  let dropsPicked = 0;
  if (collectDrops && killedCount > 0 && typeof api.sense.findEntity === 'function') {
    await api.sleep(220);
    for (let i = 0; i < 4 && !api.aborted; i++) {
      const dr = await api.sense.findEntity({ kind: 'item', maxDistance: 10 });
      if (!dr?.found || !dr.position || api.aborted) break;
      const mv = await api.actions.moveNear({ position: dr.position, distance: 0.6, verticalTolerance: 1.5, timeoutMs: 3500 });
      if (!isOk(mv) || api.aborted) break;
      await api.sleep(140);
      dropsPicked += 1;
    }
  }

  if (isOk(res) || killedCount > 0) {
    return {
      ok: true,
      outcome: 'success',
      status: 'hunted',
      killedCount: Math.max(1, killedCount),
      dropsPicked,
      targets: Array.isArray(res?.targets) ? res.targets : [],
    };
  }

  return {
    ok: false,
    outcome: 'failure',
    reason: res?.reason || 'no_huntable_animal',
    ...(typeof res?.detail === 'string' && res.detail !== '' ? { detail: res.detail } : {}),
    killedCount,
    dropsPicked,
  };
}
