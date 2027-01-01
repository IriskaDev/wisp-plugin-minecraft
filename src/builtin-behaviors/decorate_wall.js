export const meta = {
  name: 'decorate_wall',
  description: '挂墙装饰与展示：安全放置物品展示框/荧光物品展示框/画/盔甲架，向展示框挂入或旋转地图与物品，给盔甲架穿戴装备，以及向唱片机插入或弹出音乐唱片。',
  params: {
    mode: {
      type: 'string',
      default: 'place',
      description: '操作模式：place（放置展示框/画/盔甲架，传 displayItem 时顺带挂上/穿戴）/ hang_item（向附近展示框挂物品）/ rotate（旋转展示框内物品）/ armor_stand（给盔甲架穿戴装备）/ jukebox（向唱片机插拔唱片）',
    },
    itemName: {
      type: 'string',
      default: '',
      description: '放置或使用的物品 ID 或中文别名（如 item_frame/展示框、glow_item_frame/荧光展示框、painting/画、armor_stand/盔甲架、music_disc_cat/唱片）',
    },
    displayItem: {
      type: 'string',
      default: '',
      description: '可选：要挂进展示框或穿在盔甲架上的物品 ID（如 filled_map / diamond_sword / iron_helmet）',
    },
    position: {
      type: 'object',
      description: '可选：目标支撑墙面方块或唱片机坐标 { x, y, z }',
    },
    face: {
      type: 'string',
      default: 'north',
      description: '挂载朝向面：north | south | east | west | top | bottom（默认 north）',
    },
    rotations: {
      type: 'number',
      default: 1,
      description: 'rotate 模式下的旋转次数（1–7，默认 1）',
    },
    handle: {
      type: 'string',
      default: '',
      description: '可选：指定已有展示框或盔甲架实体句柄 ID',
    },
    maxDistance: {
      type: 'number',
      default: 12,
      description: '搜索附近展示框/盔甲架/唱片机的最大半径（格，3–24，默认 12）',
    },
  },
};

const ITEM_ALIASES = {
  展示框: 'item_frame',
  物品展示框: 'item_frame',
  荧光展示框: 'glow_item_frame',
  荧光物品展示框: 'glow_item_frame',
  画: 'painting',
  盔甲架: 'armor_stand',
  地图: 'filled_map',
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const norm = (s) => {
  const t = typeof s === 'string' ? s.trim() : '';
  if (!t) return '';
  return ITEM_ALIASES[t] ?? t.toLowerCase().replace(/^minecraft:/, '');
};

function parsePos(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

async function moveClose(api, pos, distance = 2.8) {
  const v = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (v?.position) {
    const d = Math.hypot(v.position.x - (pos.x + 0.5), v.position.y - (pos.y + 0.5), v.position.z - (pos.z + 0.5));
    if (d <= distance + 1.0) return { ok: true };
  }
  if (typeof api.actions.moveNear !== 'function') return { ok: true };
  return api.actions.moveNear({ position: { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 }, distance, timeoutMs: 8000 });
}

async function findNearbyEntityByNames(api, names, maxDistance, nearPos) {
  if (typeof api.sense.observe !== 'function') return null;
  const obs = await api.sense.observe({ radius: maxDistance, includeBlocks: false });
  const list = Array.isArray(obs?.entities) ? obs.entities : [];
  let best = null;
  let bestD = Infinity;
  for (const e of list) {
    if (!e || !e.position) continue;
    const en = norm(e.name ?? '');
    if (!names.has(en)) continue;
    const d = nearPos
      ? Math.hypot(e.position.x - nearPos.x, e.position.y - nearPos.y, e.position.z - nearPos.z)
      : Number(e.distance ?? 999);
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const mode = typeof p.mode === 'string' && p.mode.trim() !== '' ? p.mode.trim().toLowerCase() : 'place';
  const itemName = norm(p.itemName ?? p.item ?? '');
  const displayItem = norm(p.displayItem ?? '');
  const face = typeof p.face === 'string' && p.face.trim() !== '' ? p.face.trim().toLowerCase() : 'north';
  const pos = parsePos(p.position);
  const handle = p.handle !== undefined && p.handle !== null ? String(p.handle).trim() : '';
  const maxDistance = Math.max(3, Math.min(24, Number(p.maxDistance ?? 12) || 12));

  if (mode === 'jukebox') {
    let jbPos = pos;
    if (!jbPos && typeof api.sense.findUtilityBlock === 'function') {
      const f = await api.sense.findUtilityBlock({ kind: 'jukebox', maxDistance });
      if (f?.found && f.position) jbPos = parsePos(f.position);
    }
    if (!jbPos) return { ok: false, outcome: 'failure', reason: 'jukebox_not_found', detail: '附近没有找到唱片机' };
    await moveClose(api, jbPos, 2.8);
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    if (itemName) {
      if (typeof api.actions.useItemOnBlock !== 'function') {
        return { ok: false, outcome: 'failure', reason: 'use_item_on_block_unavailable' };
      }
      return api.actions.useItemOnBlock({ position: jbPos, itemName, face: 'top' });
    }
    if (typeof api.actions.activateBlock !== 'function') {
      return { ok: false, outcome: 'failure', reason: 'activate_block_unavailable' };
    }
    return api.actions.activateBlock({ position: jbPos });
  }

  if (mode === 'hang_item' || mode === 'rotate' || mode === 'armor_stand') {
    if (typeof api.actions.interactEntity !== 'function') {
      return { ok: false, outcome: 'failure', reason: 'interact_entity_unavailable' };
    }
    let targetHandle = handle;
    let targetPos = pos;
    if (!targetHandle) {
      const names = mode === 'armor_stand' ? new Set(['armor_stand']) : new Set(['item_frame', 'glow_item_frame']);
      const ent = await findNearbyEntityByNames(api, names, maxDistance, pos);
      if (!ent) {
        return { ok: false, outcome: 'failure', reason: 'display_entity_not_found', detail: mode === 'armor_stand' ? '附近没有找到盔甲架' : '附近没有找到物品展示框' };
      }
      targetHandle = String(ent.id ?? ent.handle ?? '');
      if (ent.position) targetPos = parsePos(ent.position);
    }
    if (targetPos) {
      await moveClose(api, targetPos, 2.8);
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    }
    if (mode === 'rotate') {
      const times = Math.max(1, Math.min(7, Math.floor(Number(p.rotations ?? 1) || 1)));
      let rotated = 0;
      for (let i = 0; i < times; i += 1) {
        if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', rotated };
        const r = await api.actions.interactEntity({ handle: targetHandle, bareHand: true });
        if (!isOk(r)) return { ok: false, outcome: 'failure', reason: r?.reason || 'rotate_failed', rotated };
        rotated += 1;
      }
      return { ok: true, outcome: 'success', status: 'rotated_item_frame', handle: targetHandle, rotated };
    }
    const useItem = displayItem || itemName;
    if (!useItem) return { ok: false, outcome: 'failure', reason: 'missing_display_item', detail: '请指定 displayItem 或 itemName' };
    return api.actions.interactEntity({ handle: targetHandle, itemName: useItem });
  }

  // mode === 'place'
  if (typeof api.actions.placeHangingEntity !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'place_hanging_unavailable' };
  }
  const hangingItem = itemName || 'item_frame';
  if (!pos) return { ok: false, outcome: 'failure', reason: 'invalid_position', detail: '放置展示框/画/盔甲架需要指定支撑方块坐标 position' };
  await moveClose(api, pos, 2.8);
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };

  const placeRes = await api.actions.placeHangingEntity({ itemName: hangingItem, position: pos, face });
  if (!isOk(placeRes)) {
    return { ok: false, outcome: placeRes?.outcome || 'failure', reason: placeRes?.reason || 'place_hanging_failed', ...(placeRes?.detail ? { detail: placeRes.detail } : {}) };
  }

  if (displayItem && typeof api.actions.interactEntity === 'function' && (hangingItem === 'item_frame' || hangingItem === 'glow_item_frame' || hangingItem === 'armor_stand')) {
    const entHandle = placeRes.entityId !== undefined ? String(placeRes.entityId) : '';
    const attachRes = await api.actions.interactEntity({
      ...(entHandle ? { handle: entHandle } : { species: hangingItem }),
      itemName: displayItem,
    });
    return {
      ok: true,
      outcome: 'success',
      status: isOk(attachRes) ? 'placed_and_displayed' : 'placed_only',
      placed: placeRes,
      displayAttempt: attachRes,
    };
  }
  return { ok: true, outcome: 'success', status: 'placed_hanging', ...placeRes };
}
