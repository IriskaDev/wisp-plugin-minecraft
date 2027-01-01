export const meta = {
  name: 'trade_villager',
  description: '查看或执行村民与流浪商人的交易（自动走近目标，支持按交易序号 tradeIndex 或目标产出 wantOutput 匹配）。',
  params: {
    mode: {
      type: 'string',
      default: 'inspect',
      description: '操作模式：inspect（查看全部交易清单）/ trade（执行交易）',
    },
    species: {
      type: 'string',
      default: '',
      description: '可选：限定 villager/村民 或 wandering_trader/流浪商人；留空自动找最近的交易对象',
    },
    handle: {
      type: 'string',
      default: '',
      description: '可选：指定实体句柄 ID',
    },
    tradeIndex: {
      type: 'number',
      description: '可选：指定交易项索引（从 0 开始）',
    },
    wantOutput: {
      type: 'string',
      default: '',
      description: '可选：按产出物品 ID 匹配交易（如 emerald / bread / enchanted_book）',
    },
    count: {
      type: 'number',
      default: 1,
      description: '交易次数上限（1–64，默认 1）',
    },
    maxDistance: {
      type: 'number',
      default: 24,
      description: '搜索附近村民/流浪商人的最大半径（格，4–32，默认 24）',
    },
  },
};

const SPECIES_ALIASES = {
  村民: 'villager',
  流浪商人: 'wandering_trader',
  商人: 'wandering_trader',
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const norm = (s) => {
  const t = typeof s === 'string' ? s.trim() : '';
  if (!t) return '';
  return SPECIES_ALIASES[t] ?? t.toLowerCase().replace(/^minecraft:/, '');
};

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.tradeVillager !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'trade_villager_unavailable' };
  }

  const mode = p.mode === 'trade' ? 'trade' : 'inspect';
  const species = norm(p.species ?? '');
  const handle = p.handle !== undefined && p.handle !== null ? String(p.handle).trim() : '';
  const wantOutput = norm(p.wantOutput ?? '');
  const tradeIndex = Number.isInteger(Number(p.tradeIndex)) && p.tradeIndex !== undefined && p.tradeIndex !== null && p.tradeIndex !== ''
    ? Math.max(0, Math.floor(Number(p.tradeIndex)))
    : undefined;
  const count = Math.max(1, Math.min(64, Math.floor(Number(p.count ?? 1) || 1)));
  const maxDistance = Math.max(4, Math.min(32, Number(p.maxDistance ?? 24) || 24));

  let targetHandle = handle;
  let targetPos = null;
  if (!targetHandle && typeof api.sense.observe === 'function') {
    const obs = await api.sense.observe({ radius: maxDistance, includeBlocks: false });
    const entities = Array.isArray(obs?.entities) ? obs.entities : [];
    const allowed = species ? new Set([species]) : new Set(['villager', 'wandering_trader']);
    let best = null;
    let bestD = Infinity;
    for (const e of entities) {
      if (!e || !e.position) continue;
      const en = norm(e.name ?? '');
      if (!allowed.has(en)) continue;
      const d = Number(e.distance ?? 999);
      if (d < bestD) {
        bestD = d;
        best = e;
      }
    }
    if (best) {
      targetHandle = String(best.id ?? best.handle ?? '');
      targetPos = best.position;
    }
  }

  if (targetPos && typeof api.actions.moveNear === 'function') {
    const v = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    const d = v?.position
      ? Math.hypot(v.position.x - targetPos.x, v.position.y - targetPos.y, v.position.z - targetPos.z)
      : 99;
    if (d > 3.6) {
      await api.actions.moveNear({
        position: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
        distance: 2.6,
        timeoutMs: 10000,
      });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    }
  }

  const res = await api.actions.tradeVillager({
    mode,
    ...(species ? { species } : {}),
    ...(targetHandle ? { handle: targetHandle } : {}),
    ...(tradeIndex !== undefined ? { tradeIndex } : {}),
    ...(wantOutput ? { wantOutput } : {}),
    count,
  });

  return isOk(res)
    ? { ok: true, outcome: 'success', ...res }
    : { ok: false, outcome: res?.outcome || 'failure', reason: res?.reason || 'trade_failed', ...(res?.detail ? { detail: res.detail } : {}) };
}
