export const meta = {
  name: 'harvest_crops',
  description: '单意图采收附近成熟耕地作物与甜浆果丛（可选自动补种并顺手拾取掉落物）；如需开垦新耕地或播种可用 use_item_on_block。',
  params: {
    maxDistance: {
      type: 'number',
      default: 12,
      description: '搜索成熟作物的水平半径（格，3–24，默认 12）',
    },
    maxCount: {
      type: 'number',
      default: 16,
      description: '单次最多采收植株数（1–32，默认 16）',
    },
    replant: {
      type: 'boolean',
      default: true,
      description: '收割耕地作物后是否用背包同种种子自动补种',
    },
    collectDrops: {
      type: 'boolean',
      default: true,
      description: '采收完成后是否顺手拾取周边地面掉落物',
    },
  },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const pKey = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.sense.scanCrops !== 'function' || typeof api.actions.harvestMatureCrop !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'harvest_primitive_unavailable' };
  }

  const maxDistance = Math.max(3, Math.min(24, Math.floor(Number(p.maxDistance ?? 12) || 12)));
  const maxCount = Math.max(1, Math.min(32, Math.floor(Number(p.maxCount ?? 16) || 16)));
  const replant = p.replant !== false;
  const collectDrops = p.collectDrops !== false;

  const excludePositions = [];
  const seen = new Set();
  let harvestedCount = 0;
  let replantedCount = 0;
  let dropsPicked = 0;
  let lastReason = '';

  for (let i = 0; i < maxCount && !api.aborted; i++) {
    const scan = await api.sense.scanCrops({ maxDistance, includeImmature: false, excludePositions });
    if (api.aborted) break;
    const crops = Array.isArray(scan?.crops) ? scan.crops : [];
    if (crops.length === 0) {
      if (harvestedCount === 0) lastReason = 'no_food_source_nearby';
      break;
    }
    const c = crops[0];
    if (!c?.position) break;
    const k = pKey(c.position);
    if (!seen.has(k)) { seen.add(k); excludePositions.push(c.position); }

    const standSpot = c.standPosition || { x: c.position.x + 0.5, y: c.position.y, z: c.position.z + 0.5 };
    const cropDist = c.kind === 'berry_bush' ? 1.2 : 1.8;
    const allowExplicitGates = p.allowFenceGates === true;
    let mv = await api.actions.moveNear({
      position: standSpot,
      distance: cropDist,
      ...(allowExplicitGates ? { allowFenceGates: true } : {}),
      timeoutMs: 6500,
    });
    if (
      !isOk(mv) &&
      !api.aborted &&
      p.allowFenceGates !== false &&
      !allowExplicitGates &&
      (mv?.reason === 'fence_gate_blocked' || mv?.reason === 'no_path')
    ) {
      mv = await api.actions.moveNear({
        position: standSpot,
        distance: cropDist,
        allowFenceGates: true,
        timeoutMs: 6500,
      });
    }
    if (api.aborted) break;
    if (!isOk(mv)) {
      lastReason = mv?.reason || 'move_failed';
      continue;
    }
    const hv = await api.actions.harvestMatureCrop({ position: c.position, replant });
    if (api.aborted) break;
    if (isOk(hv)) {
      harvestedCount += 1;
      if (hv.replanted === true) replantedCount += 1;
    } else {
      lastReason = hv?.reason || 'harvest_failed';
    }
  }

  if (collectDrops && harvestedCount > 0 && !api.aborted && typeof api.sense.findEntity === 'function') {
    await api.sleep(160);
    for (let i = 0; i < 6 && !api.aborted; i++) {
      const dr = await api.sense.findEntity({ kind: 'item', maxDistance: 6 });
      if (!dr?.found || !dr.position || api.aborted) break;
      const mv = await api.actions.moveNear({ position: dr.position, distance: 0.6, verticalTolerance: 1.5, timeoutMs: 3500 });
      if (!isOk(mv) || api.aborted) break;
      await api.sleep(140);
      dropsPicked += 1;
    }
  }

  if (harvestedCount > 0) {
    return { ok: true, outcome: 'success', status: 'harvested', harvestedCount, replantedCount, dropsPicked };
  }
  return { ok: false, outcome: 'failure', reason: lastReason || 'no_food_source_nearby', harvestedCount: 0, replantedCount: 0, dropsPicked: 0 };
}
