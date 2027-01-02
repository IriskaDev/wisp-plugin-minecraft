export const meta = {
  name: 'use_item_on_block',
  description: '持指定物品或工具右键作用于目标方块（播种、骨粉、打火石、取水/倾倒、拴绳拴栅栏、唱片机插唱片、堆肥桶、炼药锅、或自动路由放置展示框/画/盔甲架/小船，最多 24 格）。整片建田也可配合 mc_blueprint 规划施工。',
  params: {
    itemName: {
      type: 'string',
      default: '',
      description: '要使用的物品 ID（如 wooden_hoe / wheat_seeds / bone_meal / water_bucket / flint_and_steel / lead / music_disc_cat / item_frame）',
    },
    position: {
      type: 'object',
      description: '单个目标方块坐标 { x, y, z }',
    },
    positions: {
      type: 'array',
      description: '批量目标方块坐标列表 [{ x, y, z }, ...]，最多 24 个',
    },
    face: {
      type: 'string',
      default: 'top',
      description: '交互朝向面：top | bottom | north | south | east | west（默认 top）',
    },
  },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.useItemOnBlock !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'use_item_on_block_unavailable' };
  }

  const itemName = [p.itemName, p.item, p.tool, p.seed]
    .find((v) => typeof v === 'string' && v.trim() !== '')?.trim() ?? '';
  const normItem = itemName.toLowerCase().replace(/^minecraft:/, '');
  const isBoat = normItem === 'boat' || normItem === 'chest_boat' || normItem.endsWith('_boat') || normItem.endsWith('_raft');
  const isHanging =
    normItem === 'item_frame' ||
    normItem === 'glow_item_frame' ||
    normItem === 'painting' ||
    normItem === 'armor_stand';
  const face = typeof p.face === 'string' && p.face.trim() !== '' ? p.face.trim().toLowerCase() : 'top';

  const targets = [];
  if (Array.isArray(p.positions) && p.positions.length > 0) {
    for (const q of p.positions) {
      if (q && Number.isFinite(Number(q.x)) && Number.isFinite(Number(q.y)) && Number.isFinite(Number(q.z))) {
        targets.push({ x: Math.floor(Number(q.x)), y: Math.floor(Number(q.y)), z: Math.floor(Number(q.z)) });
      }
    }
  } else if (p.position && typeof p.position === 'object' && Number.isFinite(Number(p.position.x)) && Number.isFinite(Number(p.position.y)) && Number.isFinite(Number(p.position.z))) {
    targets.push({ x: Math.floor(Number(p.position.x)), y: Math.floor(Number(p.position.y)), z: Math.floor(Number(p.position.z)) });
  } else if (Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)) && Number.isFinite(Number(p.z))) {
    targets.push({ x: Math.floor(Number(p.x)), y: Math.floor(Number(p.y)), z: Math.floor(Number(p.z)) });
  }

  if (targets.length === 0) {
    return { ok: false, outcome: 'failure', reason: 'invalid_position', detail: '未提供有效的 position 或 positions' };
  }

  const capped = targets.slice(0, 24);
  const results = [];
  const failedPositions = [];
  let lastReason = '';
  let lastDetail = '';

  for (const pos of capped) {
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', usedCount: results.length, totalRequested: capped.length };
    const vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    if (vNow?.position && typeof api.actions.moveNear === 'function') {
      const feetD = Math.hypot(vNow.position.x - (pos.x + 0.5), vNow.position.y - (pos.y + 0.5), vNow.position.z - (pos.z + 0.5));
      const eyeD = Math.hypot(vNow.position.x - (pos.x + 0.5), vNow.position.y + 1.62 - (pos.y + 0.5), vNow.position.z - (pos.z + 0.5));
      const d = Math.min(feetD, eyeD);
      if (d > 4.0) {
        const allowExplicitGates = p.allowFenceGates === true;
        const moveTarget =
          face === 'north'
            ? { x: pos.x + 0.5, y: pos.y, z: pos.z - 0.5 }
            : face === 'south'
              ? { x: pos.x + 0.5, y: pos.y, z: pos.z + 1.5 }
              : face === 'west'
                ? { x: pos.x - 0.5, y: pos.y, z: pos.z + 0.5 }
                : face === 'east'
                  ? { x: pos.x + 1.5, y: pos.y, z: pos.z + 0.5 }
                  : face === 'bottom'
                    ? { x: pos.x + 0.5, y: pos.y - 1, z: pos.z + 0.5 }
                    : { x: pos.x + 0.5, y: pos.y + 1, z: pos.z + 0.5 };
        let mv = await api.actions.moveNear({
          position: moveTarget,
          distance: 2.8,
          ...(allowExplicitGates ? { allowFenceGates: true } : {}),
          timeoutMs: 7000,
        });
        if (
          !isOk(mv) &&
          !api.aborted &&
          p.allowFenceGates !== false &&
          !allowExplicitGates &&
          (mv?.reason === 'fence_gate_blocked' || mv?.reason === 'no_path')
        ) {
          mv = await api.actions.moveNear({
            position: moveTarget,
            distance: 2.8,
            allowFenceGates: true,
            timeoutMs: 7000,
          });
        }
        if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', usedCount: results.length, totalRequested: capped.length };
        if (!isOk(mv)) {
          lastReason = mv?.reason || 'move_failed';
          failedPositions.push({ ...pos, reason: lastReason });
          continue;
        }
      }
    }

    if (isBoat && typeof api.actions.placeBoat === 'function') {
      const boatRes = await api.actions.placeBoat({ position: pos, itemName });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', usedCount: results.length, totalRequested: capped.length };
      if (isOk(boatRes)) {
        results.push({ position: pos, usedItem: boatRes?.itemName || itemName, vehicleName: boatRes?.vehicleName || 'boat', ...(typeof boatRes?.entityId === 'number' ? { entityId: boatRes.entityId } : {}) });
      } else {
        lastReason = boatRes?.reason || 'boat_place_failed';
        if (typeof boatRes?.detail === 'string' && boatRes.detail !== '') lastDetail = boatRes.detail;
        failedPositions.push({ ...pos, reason: lastReason });
      }
      continue;
    }

    if (isHanging && typeof api.actions.placeHangingEntity === 'function') {
      const hangRes = await api.actions.placeHangingEntity({ itemName: normItem, position: pos, face });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', usedCount: results.length, totalRequested: capped.length };
      if (isOk(hangRes)) {
        results.push({ position: pos, usedItem: normItem, ...(typeof hangRes?.entityId === 'number' ? { entityId: hangRes.entityId } : {}) });
      } else {
        lastReason = hangRes?.reason || 'place_hanging_failed';
        if (typeof hangRes?.detail === 'string' && hangRes.detail !== '') lastDetail = hangRes.detail;
        failedPositions.push({ ...pos, reason: lastReason });
      }
      continue;
    }

    let res = await api.actions.useItemOnBlock({
      position: pos,
      face,
      ...(itemName ? { itemName } : {}),
    });
    if (
      !api.aborted &&
      !isOk(res) &&
      res?.reason === 'bucket_line_of_sight_blocked' &&
      typeof api.actions.moveNear === 'function'
    ) {
      let movedForLos = false;
      if (typeof api.sense.findSafeSpot === 'function') {
        let spot = null;
        try {
          spot = await api.sense.findSafeSpot({
            around: { x: pos.x, y: pos.y + 1, z: pos.z },
            minRadius: 1.0,
            maxRadius: 2.6,
            maxYDelta: 2,
            avoidSelfRadius: 0,
            requireAirFeet: true,
            requireLineOfSight: true,
          });
        } catch {
          spot = null;
        }
        if (spot?.found && spot.position) {
          await api.actions.moveNear({ position: spot.position, distance: 0.7, timeoutMs: 6000 });
          movedForLos = true;
        }
      }
      if (!movedForLos && !api.aborted) {
        await api.actions.moveNear({
          position: { x: pos.x + 0.5, y: pos.y + 1, z: pos.z + 0.5 },
          distance: 1.3,
          requireLineOfSight: true,
          timeoutMs: 6000,
        });
      }
      if (!api.aborted) {
        res = await api.actions.useItemOnBlock({
          position: pos,
          face,
          ...(itemName ? { itemName } : {}),
        });
      }
    }
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', usedCount: results.length, totalRequested: capped.length };
    if (isOk(res)) {
      results.push({ position: pos, usedItem: res?.usedItem || itemName || null, beforeBlock: res?.beforeBlock ?? null, afterBlock: res?.afterBlock ?? null, aboveAfterBlock: res?.aboveAfterBlock ?? null });
    } else {
      lastReason = res?.reason || 'use_item_failed';
      if (typeof res?.detail === 'string' && res.detail !== '') lastDetail = res.detail;
      failedPositions.push({ ...pos, reason: lastReason });
    }
  }

  const usedCount = results.length;
  const allOk = usedCount > 0 && failedPositions.length === 0;
  return {
    ok: allOk,
    outcome: allOk ? 'success' : 'failure',
    status: allOk ? 'used_on_block' : usedCount > 0 ? 'partial' : 'use_item_failed',
    usedCount,
    totalRequested: capped.length,
    results,
    failedPositions,
    ...(allOk ? {} : { reason: lastReason || 'use_item_failed', ...(lastDetail !== '' ? { detail: lastDetail } : {}) }),
  };
}
