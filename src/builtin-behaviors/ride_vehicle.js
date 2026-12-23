/**
 * 内置行动脚本：放小船入水、登上附近小船/载具（优先与主人同乘双人船）或下船。
 */

export const meta = {
  name: 'ride_vehicle',
  description: '操作小船/木筏/矿车等载具：支持放船入水并登船、直接登上附近空船或主人所在的双人船副驾，以及安全下船。',
  params: {
    mode: {
      type: 'string',
      default: 'auto',
      description: '操作模式：auto（有船优先上船，无船且包里有船则放船入水并登船）/ board（仅登上附近小船或载具）/ place_and_board（从背包放船入水并立刻坐上去）/ place（仅放船入水）/ dismount（下船/下马）',
    },
    itemName: {
      type: 'string',
      default: '',
      description: '可选：放船时指定背包内的小船物品名（如 birch_boat / oak_boat）；留空自动选背包里的小船',
    },
    preferPlayerName: {
      type: 'string',
      default: '',
      description: '可选：优先乘坐该玩家所在双人船的空位（如主人玩家名）；留空时也会自动优先就近同乘有空位的双人船',
    },
    position: {
      type: 'object',
      description: '可选：指定放船水面坐标或目标载具附近坐标 { x, y, z }',
    },
    maxDistance: {
      type: 'number',
      default: 16,
      description: '搜索附近小船或水面的最大距离（格，3–32，默认 16）',
    },
  },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/^minecraft:/, '');
const isBoatName = (s) => {
  const n = norm(s);
  return n === 'boat' || n === 'chest_boat' || n.endsWith('_boat') || n.endsWith('_raft');
};
const isVehicleName = (s) => {
  const n = norm(s);
  return (
    isBoatName(n) ||
    n === 'minecart' ||
    n === 'horse' ||
    n === 'donkey' ||
    n === 'mule' ||
    n === 'camel' ||
    n === 'strider' ||
    n === 'pig'
  );
};
const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function parsePos(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

async function moveCloseToPos(api, pos, distance = 2.6, timeoutMs = 10000) {
  const v = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (v?.position && dist3(v.position, { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 }) <= distance + 1.0) {
    return { ok: true, outcome: 'success' };
  }
  if (typeof api.actions.moveNear !== 'function') {
    return { ok: true, outcome: 'success' };
  }
  const mv = await api.actions.moveNear({
    position: { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 },
    distance,
    verticalTolerance: 2,
    timeoutMs,
  });
  if (!api.aborted && typeof api.actions.stopMove === 'function') {
    try { await api.actions.stopMove(); } catch {}
  }
  return mv;
}

async function findNearestVehicleCandidate(api, maxDistance, preferPlayerName) {
  if (typeof api.sense.observe !== 'function') return null;
  const obs = await api.sense.observe({ radius: maxDistance, includeBlocks: false });
  if (api.aborted || !obs || !Array.isArray(obs.entities)) return null;

  let preferPlayerPos = null;
  const preferLower = String(preferPlayerName || '').trim().toLowerCase();
  if (preferLower) {
    const pEnt = obs.entities.find(
      (e) => e && e.category === 'player' && String(e.name ?? e.displayName ?? '').trim().toLowerCase() === preferLower && e.position,
    );
    if (pEnt) preferPlayerPos = pEnt.position;
  } else {
    const anyPlayer = obs.entities.find((e) => e && e.category === 'player' && e.position);
    if (anyPlayer) preferPlayerPos = anyPlayer.position;
  }

  let best = null;
  for (const e of obs.entities) {
    if (!e || !e.position) continue;
    const ename = e.name || e.displayName || '';
    if (!isVehicleName(ename)) continue;
    const d = typeof e.distance === 'number' && Number.isFinite(e.distance) ? e.distance : maxDistance;
    if (d > maxDistance) continue;
    const nearPreferPlayer =
      preferPlayerPos !== null && dist3(e.position, preferPlayerPos) <= 2.2;
    const score = (nearPreferPlayer ? -100 : 0) + (isBoatName(ename) ? -10 : 0) + d;
    if (best === null || score < best.score) {
      best = { entity: e, score, dist: d, nearPreferPlayer };
    }
  }
  return best;
}

async function hasBoatInBag(api, requestedItem) {
  if (typeof api.sense.inventory !== 'function') return false;
  const inv = await api.sense.inventory();
  if (!inv || !inv.readable || !Array.isArray(inv.items)) return false;
  const req = norm(requestedItem);
  return inv.items.some((it) => {
    const n = norm(it?.name);
    if (!n || !(it.count > 0)) return false;
    return req ? n === req : isBoatName(n);
  });
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const rawMode = String(p.mode ?? p.action ?? 'auto').trim().toLowerCase();
  const mode =
    rawMode === 'dismount' || rawMode === 'leave' || rawMode === 'exit' || rawMode === '下船' || rawMode === '下来'
      ? 'dismount'
      : rawMode === 'place' || rawMode === '放船'
        ? 'place'
        : rawMode === 'place_and_board' || rawMode === 'launch' || rawMode === '放船并上船'
          ? 'place_and_board'
          : rawMode === 'board' || rawMode === 'mount' || rawMode === 'ride' || rawMode === '上船' || rawMode === '坐船'
            ? 'board'
            : rawMode === 'auto' || rawMode === ''
              ? 'auto'
              : null;

  if (mode === null) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_mode',
      detail: `ride_vehicle 不支持 mode="${rawMode}"，请使用 auto / board / place_and_board / place / dismount`,
    };
  }

  const maxDistance = Math.max(3, Math.min(32, Math.floor(Number(p.maxDistance ?? p.radius ?? 16) || 16)));
  const itemName = typeof p.itemName === 'string' ? p.itemName.trim() : '';
  const preferPlayerName = typeof p.preferPlayerName === 'string'
    ? p.preferPlayerName.trim()
    : typeof p.targetName === 'string'
      ? p.targetName.trim()
      : '';
  const pinnedPos = parsePos(p.position ?? (Number.isFinite(Number(p.x)) ? p : null));

  if (mode === 'dismount') {
    if (typeof api.actions.dismountVehicle !== 'function') {
      return { ok: false, outcome: 'failure', reason: 'dismount_unavailable' };
    }
    const res = await api.actions.dismountVehicle({});
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    return isOk(res)
      ? { ok: true, outcome: 'success', status: 'dismounted', ...(res.position ? { position: res.position } : {}) }
      : { ok: false, outcome: 'failure', reason: res?.reason || 'dismount_failed', ...(res?.detail ? { detail: res.detail } : {}) };
  }

  const vitals0 = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };

  if (mode === 'board' || mode === 'auto') {
    if (vitals0?.inVehicle === true) {
      return {
        ok: true,
        outcome: 'success',
        status: 'already_mounted',
        vehicleName: vitals0.vehicleName ?? 'boat',
      };
    }

    if (typeof api.actions.mountVehicle === 'function') {
      const cand = await findNearestVehicleCandidate(api, maxDistance, preferPlayerName);
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };

      if (cand !== null) {
        const targetPos = {
          x: Math.floor(cand.entity.position.x),
          y: Math.floor(cand.entity.position.y),
          z: Math.floor(cand.entity.position.z),
        };
        if (cand.dist > 3.5) {
          await moveCloseToPos(api, targetPos, 2.5, 10000);
          if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
        }
        const mRes = await api.actions.mountVehicle({
          ...(preferPlayerName ? { preferPlayerName } : {}),
          maxDistance: 5.5,
        });
        if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
        if (isOk(mRes)) {
          return {
            ok: true,
            outcome: 'success',
            status: 'mounted',
            vehicleName: mRes.vehicleName ?? cand.entity.name ?? 'boat',
            ...(mRes.position ? { position: mRes.position } : {}),
            ...(Array.isArray(mRes.ridingWith) ? { ridingWith: mRes.ridingWith } : {}),
          };
        }
        if (mode === 'board') {
          return {
            ok: false,
            outcome: 'failure',
            reason: mRes?.reason || 'mount_failed',
            ...(mRes?.detail ? { detail: mRes.detail } : {}),
          };
        }
      } else if (mode === 'board') {
        const mDirect = await api.actions.mountVehicle({
          ...(preferPlayerName ? { preferPlayerName } : {}),
          maxDistance: 5.5,
        });
        if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
        if (isOk(mDirect)) {
          return {
            ok: true,
            outcome: 'success',
            status: 'mounted',
            vehicleName: mDirect.vehicleName ?? 'boat',
            ...(mDirect.position ? { position: mDirect.position } : {}),
            ...(Array.isArray(mDirect.ridingWith) ? { ridingWith: mDirect.ridingWith } : {}),
          };
        }
        return {
          ok: false,
          outcome: 'failure',
          reason: mDirect?.reason || 'no_vehicle_nearby',
          detail: mDirect?.detail || `${maxDistance} 格内未找到可乘坐的小船或载具`,
        };
      }
    }
  }

  // place / place_and_board / auto(无附近现成船但包里有船)
  if (typeof api.actions.placeBoat !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'place_boat_unavailable' };
  }
  const hasBoat = await hasBoatInBag(api, itemName);
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  if (!hasBoat) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'no_boat_in_inventory',
      detail: '附近没有可乘坐的小船，背包里也没有小船可放；可先合成小船或靠近主人已放好的小船',
    };
  }

  let waterPos = pinnedPos;
  if (waterPos === null && typeof api.sense.findBlock === 'function') {
    const fb = await api.sense.findBlock({
      blockNames: ['water'],
      maxDistance: Math.min(maxDistance, 14),
      minDy: -3,
      maxDy: 1,
    });
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    if (fb?.found && fb.position) {
      waterPos = parsePos(fb.position);
    }
  }

  if (waterPos !== null) {
    await moveCloseToPos(api, waterPos, 3.0, 10000);
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  }

  const placeRes = await api.actions.placeBoat({
    ...(itemName ? { itemName } : {}),
    ...(waterPos ? { position: waterPos } : {}),
  });
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  if (!isOk(placeRes)) {
    return {
      ok: false,
      outcome: 'failure',
      reason: placeRes?.reason || 'boat_place_failed',
      ...(placeRes?.detail ? { detail: placeRes.detail } : {}),
    };
  }

  if (mode === 'place') {
    return {
      ok: true,
      outcome: 'success',
      status: 'placed_boat',
      vehicleName: placeRes.vehicleName ?? itemName ?? 'boat',
      ...(placeRes.position ? { position: placeRes.position } : {}),
    };
  }

  if (typeof api.actions.mountVehicle !== 'function') {
    return {
      ok: true,
      outcome: 'success',
      status: 'placed_boat',
      vehicleName: placeRes.vehicleName ?? 'boat',
      ...(placeRes.position ? { position: placeRes.position } : {}),
    };
  }

  const mountRes = await api.actions.mountVehicle({
    ...(typeof placeRes.entityId === 'number' ? { entityId: placeRes.entityId } : {}),
    maxDistance: 5.5,
  });
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  if (isOk(mountRes)) {
    return {
      ok: true,
      outcome: 'success',
      status: 'placed_and_mounted',
      vehicleName: mountRes.vehicleName ?? placeRes.vehicleName ?? 'boat',
      ...(mountRes.position ? { position: mountRes.position } : {}),
      ...(Array.isArray(mountRes.ridingWith) ? { ridingWith: mountRes.ridingWith } : {}),
    };
  }

  return {
    ok: false,
    outcome: 'failure',
    status: 'placed_boat_mount_failed',
    reason: mountRes?.reason || 'mount_failed',
    detail: mountRes?.detail || '小船已放入水中，但尝试登船失败',
    ...(placeRes.position ? { position: placeRes.position } : {}),
  };
}
