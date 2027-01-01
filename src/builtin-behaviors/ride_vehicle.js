/**
 * 内置行动脚本：放小船入水、登上附近小船/载具（优先与主人同乘双人船）或下船。
 */

export const meta = {
  name: 'ride_vehicle',
  description: '操作小船/木筏/矿车及马/驴/骡/骆驼/猪/炽足兽等坐骑：支持放船入水并登船、直接登上附近空船或坐骑、主驾位划船/骑乘前进与跳跃以及安全下船/下马。',
  params: {
    mode: {
      type: 'string',
      default: 'auto',
      description: '操作模式：auto（有载具优先上，无船且包里有船则放船并登船）/ board（登上附近载具）/ place_and_board（放船并坐上去）/ place（仅放船）/ row（划船或骑乘前进）/ ride（骑乘陆地坐骑前进、疾跑与跳跃）/ dismount（下船/下马）',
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
    targetName: {
      type: 'string',
      default: '',
      description: '可选：划船模式（row）下要追随的玩家或实体名',
    },
    direction: {
      type: 'string',
      default: '',
      description: '可选：划船模式（row）下的航行方向（north/south/east/west/northeast/northwest/southeast/southwest 或 北/南/东/西/东北/东南/西北/西南）',
    },
    position: {
      type: 'object',
      description: '可选：指定放船水面坐标、目标载具附近坐标或划船目的地坐标 { x, y, z }',
    },
    distance: {
      type: 'number',
      default: 3,
      description: '划船模式（row）的到达判定距离（格，1–12，默认 3）',
    },
    durationMs: {
      type: 'number',
      default: 12000,
      description: '划船模式（row）的最长持续时间（毫秒，500–30000，默认 12000）',
    },
    autoDismountAtShore: {
      type: 'boolean',
      default: false,
      description: '划船模式（row）靠岸或遇陆地阻挡时是否自动下船（默认 false）',
    },
    maxDistance: {
      type: 'number',
      default: 16,
      description: '搜索附近小船或水面的最大距离（格，3–32，默认 16）',
    },
    jump: {
      type: 'boolean',
      default: false,
      description: '陆地坐骑模式（ride）下是否主动起跳一次（默认 false）',
    },
    sprint: {
      type: 'boolean',
      default: false,
      description: '陆地坐骑模式（ride）下是否疾跑（默认 false）',
    },
  },
};

const ROW_DIRECTIONS = {
  north: { dx: 0, dz: -1 },
  n: { dx: 0, dz: -1 },
  北: { dx: 0, dz: -1 },
  south: { dx: 0, dz: 1 },
  s: { dx: 0, dz: 1 },
  南: { dx: 0, dz: 1 },
  east: { dx: 1, dz: 0 },
  e: { dx: 1, dz: 0 },
  东: { dx: 1, dz: 0 },
  west: { dx: -1, dz: 0 },
  w: { dx: -1, dz: 0 },
  西: { dx: -1, dz: 0 },
  northeast: { dx: Math.SQRT1_2, dz: -Math.SQRT1_2 },
  ne: { dx: Math.SQRT1_2, dz: -Math.SQRT1_2 },
  东北: { dx: Math.SQRT1_2, dz: -Math.SQRT1_2 },
  southeast: { dx: Math.SQRT1_2, dz: Math.SQRT1_2 },
  se: { dx: Math.SQRT1_2, dz: Math.SQRT1_2 },
  东南: { dx: Math.SQRT1_2, dz: Math.SQRT1_2 },
  northwest: { dx: -Math.SQRT1_2, dz: -Math.SQRT1_2 },
  nw: { dx: -Math.SQRT1_2, dz: -Math.SQRT1_2 },
  西北: { dx: -Math.SQRT1_2, dz: -Math.SQRT1_2 },
  southwest: { dx: -Math.SQRT1_2, dz: Math.SQRT1_2 },
  sw: { dx: -Math.SQRT1_2, dz: Math.SQRT1_2 },
  西南: { dx: -Math.SQRT1_2, dz: Math.SQRT1_2 },
};

function parseRowDirection(raw) {
  if (typeof raw !== 'string') return null;
  const k = raw.trim().toLowerCase();
  if (!k) return null;
  return ROW_DIRECTIONS[k] ?? null;
}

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
    n === 'skeleton_horse' ||
    n === 'zombie_horse' ||
    n === 'llama' ||
    n === 'trader_llama' ||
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
      : rawMode === 'row' || rawMode === 'sail' || rawMode === 'steer' || rawMode === 'drive' || rawMode === '划船' || rawMode === '开船'
        ? 'row'
        : rawMode === 'place' || rawMode === '放船'
          ? 'place'
          : rawMode === 'place_and_board' || rawMode === 'launch' || rawMode === '放船并上船'
            ? 'place_and_board'
            : rawMode === 'ride' || rawMode === '骑马' || rawMode === '骑乘'
              ? 'ride'
              : rawMode === 'board' || rawMode === 'mount' || rawMode === '上船' || rawMode === '坐船'
                ? 'board'
                : rawMode === 'auto' || rawMode === ''
                  ? 'auto'
                  : null;

  if (mode === null) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_mode',
      detail: `ride_vehicle 不支持 mode="${rawMode}"，请使用 auto / board / place_and_board / place / row / dismount`,
    };
  }

  const maxDistance = Math.max(3, Math.min(32, Math.floor(Number(p.maxDistance ?? p.radius ?? 16) || 16)));
  const itemName = typeof p.itemName === 'string' ? p.itemName.trim() : '';
  const preferPlayerName = typeof p.preferPlayerName === 'string'
    ? p.preferPlayerName.trim()
    : typeof p.targetName === 'string'
      ? p.targetName.trim()
      : '';
  const targetName = typeof p.targetName === 'string' ? p.targetName.trim() : '';
  const rowDir = parseRowDirection(p.direction);
  const rowDistance = Math.max(1, Math.min(12, Number(p.distance ?? 3) || 3));
  const rowDurationMs = Math.max(500, Math.min(30000, Math.floor(Number(p.durationMs ?? p.timeoutMs ?? 12000) || 12000)));
  const autoDismountAtShore = p.autoDismountAtShore === true;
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

  if (mode === 'row' || mode === 'ride') {
    const vNowVeh = vitals0;
    const ridingNonBoat =
      vNowVeh?.inVehicle === true &&
      typeof vNowVeh.vehicleName === 'string' &&
      !isBoatName(vNowVeh.vehicleName);
    if ((mode === 'ride' || ridingNonBoat) && typeof api.actions.steerMount === 'function') {
      if (vNowVeh?.inVehicle !== true) {
        if (typeof api.actions.mountVehicle === 'function') {
          const cand = await findNearestVehicleCandidate(api, maxDistance, preferPlayerName);
          if (cand !== null) {
            if (cand.dist > 3.5) {
              await moveCloseToPos(api, {
                x: Math.floor(cand.entity.position.x),
                y: Math.floor(cand.entity.position.y),
                z: Math.floor(cand.entity.position.z),
              }, 2.5, 10000);
            }
            const mRes = await api.actions.mountVehicle({ maxDistance: 5.5 });
            if (!isOk(mRes)) {
              return { ok: false, outcome: 'failure', reason: mRes?.reason || 'mount_failed', ...(mRes?.detail ? { detail: mRes.detail } : {}) };
            }
          } else {
            return { ok: false, outcome: 'failure', reason: 'no_mount_nearby', detail: `${maxDistance} 格内未找到可骑乘的坐骑` };
          }
        } else {
          return { ok: false, outcome: 'failure', reason: 'not_in_vehicle' };
        }
      }
      const mountRes = await api.actions.steerMount({
        ...(pinnedPos ? { position: pinnedPos } : {}),
        ...(targetName ? { targetName } : {}),
        ...(rowDir ? { direction: rowDir } : {}),
        distance: rowDistance,
        durationMs: rowDurationMs,
        sprint: p.sprint === true,
        jump: p.jump === true,
      });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
      return isOk(mountRes)
        ? { ok: true, outcome: 'success', status: 'steered_mount', ...mountRes }
        : { ok: false, outcome: 'failure', reason: mountRes?.reason || 'steer_mount_failed', ...(mountRes?.detail ? { detail: mountRes.detail } : {}) };
    }
    if (typeof api.actions.steerBoat !== 'function') {
      return { ok: false, outcome: 'failure', reason: 'steer_boat_unavailable' };
    }
    let curVitals = vitals0;
    if (curVitals?.inVehicle !== true) {
      let boarded = false;
      if (typeof api.actions.mountVehicle === 'function') {
        const cand = await findNearestVehicleCandidate(api, maxDistance, preferPlayerName);
        if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
        if (cand !== null) {
          if (cand.dist > 3.5) {
            await moveCloseToPos(api, {
              x: Math.floor(cand.entity.position.x),
              y: Math.floor(cand.entity.position.y),
              z: Math.floor(cand.entity.position.z),
            }, 2.5, 10000);
            if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
          }
          const mRes = await api.actions.mountVehicle({ maxDistance: 5.5 });
          if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
          if (isOk(mRes)) boarded = true;
        }
      }
      if (!boarded && typeof api.actions.placeBoat === 'function' && (await hasBoatInBag(api, itemName))) {
        const placeRes = await api.actions.placeBoat({
          ...(itemName ? { itemName } : {}),
        });
        if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
        if (isOk(placeRes) && typeof api.actions.mountVehicle === 'function') {
          const mRes2 = await api.actions.mountVehicle({
            ...(typeof placeRes.entityId === 'number' ? { entityId: placeRes.entityId } : {}),
            maxDistance: 5.5,
          });
          if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
          if (isOk(mRes2)) boarded = true;
        }
      }
      if (!boarded) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'not_in_boat',
          detail: '当前不在小船上，附近也没有现成小船或背包小船可下水',
        };
      }
      curVitals = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    }
    if (curVitals?.inVehicle === true && curVitals?.isVehicleDriver === false) {
      const driverName = curVitals.vehicleDriverName || '同伴';
      return {
        ok: false,
        outcome: 'failure',
        reason: 'not_vehicle_driver',
        detail: `当前坐在副驾位，由 ${driverName} 掌舵；若要自己划船请先下船另坐一艘`,
      };
    }
    const steerArgs = {
      ...(pinnedPos ? { position: pinnedPos } : {}),
      ...(targetName ? { targetName } : {}),
      ...(rowDir ? { direction: rowDir } : {}),
      distance: rowDistance,
      timeoutMs: rowDurationMs,
      autoDismountAtShore,
    };
    const steerRes = await api.actions.steerBoat(steerArgs);
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    return isOk(steerRes)
      ? {
          ok: true,
          outcome: 'success',
          status: steerRes.status ?? 'steered_boat',
          ...(steerRes.position ? { position: steerRes.position } : {}),
          ...(typeof steerRes.moved === 'number' ? { moved: steerRes.moved } : {}),
          ...(typeof steerRes.distance === 'number' ? { distance: steerRes.distance } : {}),
          ...(typeof steerRes.remainingDistance === 'number' ? { remainingDistance: steerRes.remainingDistance } : {}),
        }
      : {
          ok: false,
          outcome: 'failure',
          reason: steerRes?.reason || 'steer_boat_failed',
          ...(steerRes?.detail ? { detail: steerRes.detail } : {}),
          ...(steerRes?.position ? { position: steerRes.position } : {}),
          ...(typeof steerRes?.moved === 'number' ? { moved: steerRes.moved } : {}),
        };
  }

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
            ...(typeof mRes.isDriver === 'boolean' ? { isDriver: mRes.isDriver } : {}),
            ...(mRes.driverName ? { driverName: mRes.driverName } : {}),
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
            ...(typeof mDirect.isDriver === 'boolean' ? { isDriver: mDirect.isDriver } : {}),
            ...(mDirect.driverName ? { driverName: mDirect.driverName } : {}),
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
      ...(typeof mountRes.isDriver === 'boolean' ? { isDriver: mountRes.isDriver } : {}),
      ...(mountRes.driverName ? { driverName: mountRes.driverName } : {}),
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
