export const meta = {
  name: 'run_sequence',
  description: '在单次 Worker 中连续顺序执行 1–8 个原子动作（避免连招之间原地停顿思考）；任一步失败默认立即停步并精确回报已完成步数与卡点原因。',
  params: {
    steps: {
      type: 'array',
      description: '有序步骤列表 [{ action, params }, ...]（兼容 name / behavior / type），支持 goto / move_direction / dig_blocks / place_blocks / place_utility / interact_block / use_item_on_block / collect_drops / craft / smelt / equip / eat / hunt_animal / harvest_crops / sleep_in_bed / look_around / wait',
    },
    stopOnFailure: {
      type: 'boolean',
      default: true,
      description: '某一步失败时是否立即中止序列（默认 true）',
    },
  },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const LOGS = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log', 'pale_oak_log'];
const CN_LOGS = { 金合欢原木: 'acacia_log', 金合欢: 'acacia_log', 金合欢木: 'acacia_log', 橡木原木: 'oak_log', 橡树原木: 'oak_log', 橡木: 'oak_log', 白桦原木: 'birch_log', 桦木原木: 'birch_log', 白桦: 'birch_log', 云杉原木: 'spruce_log', 松木原木: 'spruce_log', 云杉: 'spruce_log', 丛林原木: 'jungle_log', 深色橡木原木: 'dark_oak_log', 红树原木: 'mangrove_log', 樱花原木: 'cherry_log', 苍白橡木原木: 'pale_oak_log' };
const pKey = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const isLogBlockName = (n) =>
  LOGS.includes(n) ||
  n.endsWith('_log') ||
  n.endsWith('_stem') ||
  n.endsWith('_wood') ||
  n === 'bamboo_block';
const DIRS = { n: [0, -1], north: [0, -1], s: [0, 1], south: [0, 1], e: [1, 0], east: [1, 0], w: [-1, 0], west: [-1, 0], ne: [0.707, -0.707], northeast: [0.707, -0.707], nw: [-0.707, -0.707], northwest: [-0.707, -0.707], se: [0.707, 0.707], southeast: [0.707, 0.707], sw: [-0.707, 0.707], southwest: [-0.707, 0.707] };

async function execStep(api, rawAct, p) {
  const act = String(rawAct || '').trim().toLowerCase();
  const fail = (reason, extra = {}) => ({ ok: false, outcome: 'failure', reason, ...extra });
  const failFrom = (r, fallbackReason, extra = {}) => fail(
    r?.reason || fallbackReason,
    ...(typeof r?.detail === 'string' && r.detail.trim() !== '' ? [{ detail: r.detail, ...extra }] : [extra]),
  );
  const ok = (o = {}) => ({ ok: true, outcome: 'success', ...o });

  if (act === 'wait' || act === 'sleep_ms') {
    const ms = Math.max(50, Math.min(10000, Math.floor(Number(p.ms ?? p.durationMs ?? 500) || 500)));
    const slept = await api.sleep(ms);
    return slept && !api.aborted ? ok({ waitedMs: ms }) : fail('aborted');
  }
  if (act === 'look' || act === 'look_around') {
    const pos = p.position && Number.isFinite(Number(p.position.x)) ? p.position : null;
    if (pos && typeof api.actions.lookAt === 'function') {
      const r = await api.actions.lookAt({ position: pos });
      return isOk(r) ? ok() : failFrom(r, 'look_failed');
    }
    const v = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    if (v?.position && typeof api.actions.lookAt === 'function') {
      await api.actions.lookAt({ position: { x: v.position.x + 3, y: v.position.y + 1.5, z: v.position.z } });
      return ok();
    }
    return fail('look_unavailable');
  }
  if (act === 'goto' || act === 'goto_position') {
    const pos = p.position && Number.isFinite(Number(p.position.x)) ? p.position : (Number.isFinite(Number(p.x)) ? { x: Number(p.x), y: Number(p.y), z: Number(p.z) } : null);
    if (!pos) return fail('invalid_position');
    const dist = Math.max(0.5, Math.min(6, Number(p.distance ?? p.tolerance ?? 1.8) || 1.8));
    const r = await api.actions.moveNear({
      position: pos,
      distance: dist,
      precisionFirst: true,
      allowOpenDoors: p.allowOpenDoors !== false,
      timeoutMs: Math.min(15000, Math.max(2000, Number(p.timeoutMs ?? 12000) || 12000)),
    });
    return isOk(r) ? ok({ position: pos }) : failFrom(r, 'move_failed');
  }
  if (act === 'move_direction') {
    const v = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    if (!v?.position) return fail('self_position_missing');
    const vec = DIRS[String(p.direction ?? '').trim().toLowerCase()] || [0, 1];
    const step = Math.max(1, Math.min(24, Number(p.steps ?? p.distance ?? p.blocks ?? 16) || 16));
    const moveDist = step <= 1 ? 0.6 : step <= 2 ? 1.75 : step <= 3 ? 1.8 : 2.2;
    const target = { x: Number((v.position.x + vec[0] * step).toFixed(2)), y: v.position.y, z: Number((v.position.z + vec[1] * step).toFixed(2)) };
    const r = await api.actions.moveNear({
      position: target,
      distance: moveDist,
      precisionFirst: true,
      allowOpenDoors: p.allowOpenDoors !== false,
      timeoutMs: 10000,
    });
    return isOk(r) ? ok({ position: target }) : failFrom(r, 'move_failed');
  }
  if (act === 'follow' || act === 'follow_player') {
    const pl = typeof api.sense.findPlayer === 'function' ? await api.sense.findPlayer({ maxDistance: 32 }) : null;
    if (!pl?.found || !pl.position) return fail('player_not_found');
    const r = await api.actions.moveNear({ position: pl.position, distance: Number(p.distance ?? 3) || 3, timeoutMs: 8000 });
    return isOk(r) ? ok({ target: pl.name }) : failFrom(r, 'move_failed');
  }
  if (act === 'dig' || act === 'dig_blocks') {
    const list = Array.isArray(p.positions) ? p.positions : (p.position ? [p.position] : (Number.isFinite(Number(p.x)) ? [{ x: p.x, y: p.y, z: p.z }] : []));
    let dug = 0;
    if (list.length > 0) {
      for (const q of list.slice(0, 48)) {
        const tp = { x: Math.floor(Number(q.x)), y: Math.floor(Number(q.y)), z: Math.floor(Number(q.z)) };
        const vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
        if (vNow?.position && Math.hypot(vNow.position.x - (tp.x + 0.5), vNow.position.y - (tp.y + 0.5), vNow.position.z - (tp.z + 0.5)) > 4.2) {
          const mv = await api.actions.moveNear({ position: { x: tp.x + 0.5, y: tp.y, z: tp.z + 0.5 }, distance: 3.0, timeoutMs: 7000 });
          if (!isOk(mv)) return failFrom(mv, 'move_failed', { dug });
        }
        const dr = await api.actions.dig({ position: tp, autoEquipTool: true });
        if (!isOk(dr)) return failFrom(dr, 'dig_failed', { dug });
        dug += 1;
      }
      return ok({ dug });
    }
    const nm = String(p.blockName ?? p.blockType ?? p.target ?? p.block ?? '').trim().toLowerCase();
    if (!nm) return fail('invalid_position');
    const normNm = nm.startsWith('minecraft:') ? nm.slice(10) : nm;
    const isGenericLog = ['tree', 'trees', 'wood', 'woods', 'log', 'logs', 'nearby_log', 'nearest_log', '原木', '木头', '木材', '树', '树木', '树干', '树林', '附近的树', '附近原木'].includes(normNm);
    const cands = isGenericLog ? LOGS : [CN_LOGS[normNm] || normNm];
    const isLogTarget = cands.some(isLogBlockName);
    const cnt = Math.max(1, Math.min(48, Number(p.count ?? 4) || 4));
    const ex = [];
    const seen = new Set();
    for (let iter = 0; iter < cnt + 8 && dug < cnt && !api.aborted; iter++) {
      if (isLogTarget && typeof api.sense.scanNaturalTree === 'function') {
        const scanArgs = { maxDistance: 12, excludePositions: ex };
        if (!isGenericLog && cands.length === 1) scanArgs.species = cands[0];
        const tree = await api.sense.scanNaturalTree(scanArgs);
        if (api.aborted) break;
        if (tree?.found && Array.isArray(tree.logs) && tree.logs.length > 0) {
          const uniqueLogs = [];
          const localSeen = new Set();
          for (const raw of tree.logs) {
            const lp = { x: Math.floor(raw.x), y: Math.floor(raw.y), z: Math.floor(raw.z) };
            const k = pKey(lp);
            if (!localSeen.has(k)) { localSeen.add(k); uniqueLogs.push(lp); }
            if (!seen.has(k)) { seen.add(k); ex.push(lp); }
          }
          const baseKeys = new Set((tree.basePositions ?? []).map((b) => pKey(b)));
          const minY = typeof tree.minY === 'number' ? tree.minY : Math.min(...uniqueLogs.map((l) => l.y));
          const orderedLogs = baseKeys.size > 0 && uniqueLogs.length > baseKeys.size
            ? [
                ...uniqueLogs.filter((l) => !baseKeys.has(pKey(l)) && l.y <= minY + 4).sort((a, b) => a.y - b.y),
                ...uniqueLogs.filter((l) => !baseKeys.has(pKey(l)) && l.y > minY + 4).sort((a, b) => b.y - a.y),
                ...uniqueLogs.filter((l) => baseKeys.has(pKey(l))).sort((a, b) => a.y - b.y),
              ]
            : [...uniqueLogs].sort((a, b) => a.y - b.y);
          const scaffPositions = [];
          let didScaffold = false;
          try {
            for (const lp of orderedLogs) {
              if (api.aborted) break;
              let vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
              if (api.aborted) break;
              const horiz = vNow?.position ? Math.hypot(vNow.position.x - (lp.x + 0.5), vNow.position.z - (lp.z + 0.5)) : Infinity;
              if (horiz > 3.0) {
                const footY0 = vNow?.position ? Math.floor(vNow.position.y) : minY;
                const mvH = await api.actions.moveNear({ position: { x: lp.x + 0.5, y: lp.y > footY0 ? footY0 : lp.y, z: lp.z + 0.5 }, distance: 1.8, verticalTolerance: 2, timeoutMs: 7000 });
                if (!isOk(mvH)) return failFrom(mvH, 'move_failed', { dug });
                vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : vNow;
                if (api.aborted) break;
              }
              const footY = vNow?.position ? Math.floor(vNow.position.y) : minY;
              let pillarAnchored = false;
              if (lp.y - footY > 4 && typeof api.actions.pillarScaffold === 'function') {
                const pr = await api.actions.pillarScaffold({
                  count: Math.max(1, Math.min(3, Math.ceil(lp.y - (footY + 4)))),
                  maxHeightDelta: 3,
                  allowCheapFromInventory: true,
                });
                if (Array.isArray(pr?.placedPositions) && pr.placedPositions.length > 0) {
                  didScaffold = true;
                  pillarAnchored = true;
                  scaffPositions.push(...pr.placedPositions);
                }
                if (api.aborted) break;
              }
              if (!pillarAnchored) {
                const eyeD = vNow?.position ? Math.hypot(vNow.position.x - (lp.x + 0.5), vNow.position.y + 1.62 - (lp.y + 0.5), vNow.position.z - (lp.z + 0.5)) : Infinity;
                if (eyeD > 4.5) {
                  const mv = await api.actions.moveNear({ position: { x: lp.x + 0.5, y: lp.y > footY + 1 ? footY : lp.y, z: lp.z + 0.5 }, distance: 1.8, verticalTolerance: 2, timeoutMs: 7000 });
                  if (!isOk(mv)) return failFrom(mv, 'move_failed', { dug });
                }
              }
              const dr = await api.actions.dig({ position: lp, autoEquipTool: true });
              if (!isOk(dr)) return failFrom(dr, 'dig_failed', { dug });
              dug += 1;
            }
          } finally {
            if (!api.aborted && (didScaffold || scaffPositions.length > 0) && typeof api.actions.reclaimScaffolds === 'function') {
              try {
                await api.actions.reclaimScaffolds(scaffPositions.length > 0 ? { positions: scaffPositions } : {});
              } catch {}
            }
          }
          continue;
        }
      }
      const fb = await api.sense.findBlock({ blockNames: cands, maxDistance: 12, minDy: 0, excludePositions: ex });
      const fbUse = fb?.found && fb.position
        ? fb
        : await api.sense.findBlock({ blockNames: cands, maxDistance: 12, minDy: -1, excludePositions: ex });
      if (!fbUse?.found || !fbUse.position) break;
      const fp = { x: Math.floor(fbUse.position.x), y: Math.floor(fbUse.position.y), z: Math.floor(fbUse.position.z) };
      const fk = pKey(fp);
      if (!seen.has(fk)) { seen.add(fk); ex.push(fp); }
      const mv = await api.actions.moveNear({ position: fp, distance: 3.0, timeoutMs: 7000 });
      if (!isOk(mv)) return failFrom(mv, 'move_failed', { dug });
      const dr = await api.actions.dig({ position: fp, autoEquipTool: true });
      if (!isOk(dr)) return failFrom(dr, 'dig_failed', { dug });
      dug += 1;
    }
    return dug > 0 ? ok({ dug }) : fail('no_target_block');
  }
  if (act === 'place' || act === 'place_blocks' || act === 'place_utility' || act === 'place_torches') {
    const defTorch = act === 'place_torches' ? (p.torchType || 'torch') : '';
    const rawList = Array.isArray(p.blocks)
      ? p.blocks
      : Array.isArray(p.positions)
        ? p.positions
        : p.position
          ? [{ ...(Array.isArray(p.position) ? { x: p.position[0], y: p.position[1], z: p.position[2] } : p.position), itemName: p.itemName || p.item || p.kind || defTorch }]
          : Number.isFinite(Number(p.x))
            ? [{ x: p.x, y: p.y, z: p.z, itemName: p.itemName || p.item || p.kind || defTorch }]
            : [];
    const fallbackItem = [p.itemName, p.blockName, p.block, p.blockType, p.item, p.kind, defTorch].find((v) => typeof v === 'string' && v.trim() !== '')?.trim() ?? '';
    if (rawList.length === 0 && act === 'place_torches') {
      const vSelf = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      if (!vSelf?.position) return fail('invalid_position');
      const count = Math.max(1, Math.min(16, Math.floor(Number(p.count ?? 1) || 1)));
      const rad = Math.max(1, Math.min(8, Math.floor(Number(p.radius ?? 4) || 4)));
      const item = fallbackItem || 'torch';
      const sx = Math.floor(vSelf.position.x), sy = Math.floor(vSelf.position.y), sz = Math.floor(vSelf.position.z);
      const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [rad, 0], [-rad, 0], [0, rad], [0, -rad], [1, 1], [-1, -1], [1, -1], [-1, 1], [2, 0], [-2, 0], [0, 2], [0, -2]];
      const placedPos = [];
      let lastReason = 'place_failed';
      let lastDetail = '';
      for (const [dx, dz] of offsets) {
        if (placedPos.length >= count || api.aborted) break;
        const tp = { x: sx + dx, y: sy, z: sz + dz };
        const pr = await api.actions.place({ position: tp, itemName: item });
        if (isOk(pr)) placedPos.push(tp);
        else if (pr?.reason) {
          lastReason = pr.reason;
          lastDetail = typeof pr.detail === 'string' ? pr.detail : '';
        }
      }
      return placedPos.length > 0 ? ok({ placed: placedPos.length, positions: placedPos }) : fail(lastReason, lastDetail ? { detail: lastDetail } : {});
    }
    if (rawList.length === 0) return fail('invalid_position');
    let placed = 0;
    let placedDoor = false;
    for (const q of rawList.slice(0, 96)) {
      const tp = Array.isArray(q)
        ? { x: Math.floor(Number(q[0])), y: Math.floor(Number(q[1])), z: Math.floor(Number(q[2])) }
        : { x: Math.floor(Number(q?.x)), y: Math.floor(Number(q?.y)), z: Math.floor(Number(q?.z)) };
      if (!Number.isFinite(tp.x) || !Number.isFinite(tp.y) || !Number.isFinite(tp.z)) continue;
      const it = (q && typeof q === 'object' && !Array.isArray(q)
        ? [q.itemName, q.block, q.blockType, q.name, q.item, fallbackItem].find((v) => typeof v === 'string' && v.trim() !== '')?.trim()
        : fallbackItem) ?? '';
      const qObj = q && typeof q === 'object' && !Array.isArray(q) ? q : {};
      const pickProp = (k, allowed) => { const v = typeof qObj[k] === 'string' ? qObj[k].trim().toLowerCase() : typeof p[k] === 'string' ? p[k].trim().toLowerCase() : ''; return allowed.includes(v) ? v : ''; };
      const qFacing = pickProp('facing', ['north', 'south', 'east', 'west', 'up', 'down']);
      const qHalf = pickProp('half', ['top', 'bottom']);
      const qAxis = pickProp('axis', ['x', 'y', 'z']);
      const qFace = pickProp('face', ['floor', 'wall', 'ceiling']);
      const vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      if (vNow?.position && Math.hypot(vNow.position.x - (tp.x + 0.5), vNow.position.y - (tp.y + 0.5), vNow.position.z - (tp.z + 0.5)) > 4.2) {
        const mv = await api.actions.moveNear({ position: { x: tp.x + 0.5, y: tp.y, z: tp.z + 0.5 }, distance: 3.0, timeoutMs: 7000 });
        if (!isOk(mv)) return failFrom(mv, 'move_failed', { placed, ...(placedDoor ? { placedDoor: true } : {}) });
      }
      const pr = await api.actions.place({ position: tp, ...(it ? { itemName: it } : {}), ...(qFacing ? { facing: qFacing } : {}), ...(qHalf ? { half: qHalf } : {}), ...(qAxis ? { axis: qAxis } : {}), ...(qFace ? { face: qFace } : {}) });
      if (!isOk(pr)) return failFrom(pr, 'place_failed', { placed, ...(placedDoor ? { placedDoor: true } : {}) });
      placed += 1;
      if (it.endsWith('_door') || it.endsWith('_bed')) placedDoor = true;
    }
    return placed > 0 ? ok({ placed, ...(placedDoor ? { placedDoor: true } : {}) }) : fail('invalid_position');
  }
  if (act === 'interact_block' || act === 'activate') {
    let pos = p.position && Number.isFinite(Number(p.position.x))
      ? p.position
      : (Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)) && Number.isFinite(Number(p.z))
        ? { x: Number(p.x), y: Number(p.y), z: Number(p.z) }
        : null);
    if (!pos && typeof p.target === 'string') {
      const m = p.target.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
      if (m) pos = { x: Math.floor(Number(m[1])), y: Math.floor(Number(m[2])), z: Math.floor(Number(m[3])) };
    }
    if (!pos && typeof api.sense.findUtilityBlock === 'function') {
      const d = await api.sense.findUtilityBlock({ kind: 'door', maxDistance: 8 });
      if (d?.found && d.position) pos = d.position;
    }
    if (!pos) return fail('no_target_block');
    const mv = await api.actions.moveNear({ position: pos, distance: 2.5, timeoutMs: 6000 });
    if (!isOk(mv)) return failFrom(mv, 'move_failed');
    let desiredState = 'toggle';
    for (const raw of [p.desiredState, p.state, p.action]) {
      if (typeof raw !== 'string') continue;
      const s = raw.trim().toLowerCase();
      if (s === 'open') { desiredState = 'open'; break; }
      if (s === 'close' || s === 'closed') { desiredState = 'closed'; break; }
    }
    const ar = await api.actions.activateBlock({ position: pos, desiredState });
    return isOk(ar) ? ok({ position: pos, open: ar.open }) : failFrom(ar, 'activate_failed');
  }
  if (act === 'use_item_on_block') {
    const pos = p.position && Number.isFinite(Number(p.position.x)) ? p.position : (Number.isFinite(Number(p.x)) ? { x: Number(p.x), y: Number(p.y), z: Number(p.z) } : null);
    if (!pos) return fail('invalid_position');
    const mv = await api.actions.moveNear({ position: { x: pos.x + 0.5, y: pos.y + 1, z: pos.z + 0.5 }, distance: 2.8, timeoutMs: 6000 });
    if (!isOk(mv)) return failFrom(mv, 'move_failed');
    const ur = await api.actions.useItemOnBlock({ position: pos, ...(p.itemName || p.item ? { itemName: p.itemName || p.item } : {}), face: p.face || 'top' });
    return isOk(ur) ? ok(ur) : failFrom(ur, 'use_item_failed');
  }
  if (act === 'collect_drops') {
    const maxN = Math.max(1, Math.min(32, Number(p.maxItems ?? 4) || 4));
    const maxD = Math.max(2, Math.min(24, Number(p.maxDistance ?? 12) || 12));
    let picked = 0;
    for (let i = 0; i < maxN && !api.aborted; i++) {
      const dr = await api.sense.findEntity({ kind: 'item', maxDistance: maxD });
      if (!dr?.found || !dr.position) break;
      const mv = await api.actions.moveNear({ position: dr.position, distance: 0.6, verticalTolerance: 1.5, timeoutMs: 4000 });
      if (!isOk(mv)) { if (picked === 0) return failFrom(mv, 'unreachable'); break; }
      await api.sleep(140);
      picked += 1;
    }
    return ok({ picked });
  }
  if (act === 'craft' || act === 'craft_item') {
    const it = [p.itemName, p.item, p.name, p.target].find((v) => typeof v === 'string' && v.trim() !== '')?.trim() ?? '';
    if (!it) return fail('missing_item_name');
    const cr = await api.actions.craft({ itemName: it, count: Math.max(1, Math.min(64, Number(p.count ?? 1) || 1)), autoExpandBase: p.autoExpandBase !== false, ...(p.tablePos ? { tablePos: p.tablePos } : {}) });
    return isOk(cr) ? ok({ itemName: it, craftedCount: cr.craftedCount }) : failFrom(cr, 'craft_failed');
  }
  if (act === 'smelt' || act === 'smelt_item') {
    let fPos = p.position || null;
    if (!fPos && typeof api.sense.findUtilityBlock === 'function') {
      const f = await api.sense.findUtilityBlock({ kind: 'furnace', maxDistance: 24, includeBaseAnchor: true });
      if (f?.found && f.position) fPos = f.position;
    }
    if (!fPos) return fail('no_furnace');
    const mv = await api.actions.moveNear({ position: fPos, distance: 3.0, timeoutMs: 7000 });
    if (!isOk(mv)) return failFrom(mv, 'move_failed');
    const sr = await api.actions.useFurnace({ position: fPos, action: p.action || 'load', ...(p.inputItem ? { inputItem: p.inputItem } : {}), ...(p.inputCount ? { inputCount: p.inputCount } : {}), ...(p.fuelItem ? { fuelItem: p.fuelItem } : {}) });
    return isOk(sr) ? ok(sr) : failFrom(sr, 'smelt_failed');
  }
  if (act === 'equip' || act === 'equip_item') {
    const it = String(p.itemName ?? p.item ?? '').trim();
    if (!it) return fail('missing_item_name');
    const er = await api.actions.equip({ itemName: it, destination: p.destination || 'hand' });
    return isOk(er) ? ok({ itemName: it }) : failFrom(er, 'equip_failed');
  }
  if (act === 'eat' || act === 'eat_food') {
    const er = await api.actions.eat(p.itemName ? { itemName: p.itemName } : {});
    return isOk(er) ? ok(er) : failFrom(er, 'no_safe_food');
  }
  if (act === 'hunt' || act === 'hunt_animal') {
    const hr = await api.actions.huntPassiveFood({ maxKills: Math.max(1, Math.min(16, Number(p.maxKills ?? 1) || 1)), maxDistance: Math.max(4, Math.min(32, Number(p.maxDistance ?? 20) || 20)), ...(p.species ? { species: p.species } : {}) });
    return isOk(hr) || (hr?.killedCount ?? 0) > 0 ? ok(hr) : failFrom(hr, 'no_huntable_animal');
  }
  if (act === 'harvest' || act === 'harvest_crops') {
    const scan = await api.sense.scanCrops({ maxDistance: Math.max(3, Math.min(20, Number(p.maxDistance ?? 12) || 12)), includeImmature: false });
    const crops = Array.isArray(scan?.crops) ? scan.crops : [];
    if (crops.length === 0) return fail('no_food_source_nearby');
    const c = crops[0];
    const mv = await api.actions.moveNear({ position: c.standPosition || c.position, distance: 1.5, timeoutMs: 6000 });
    if (!isOk(mv)) return failFrom(mv, 'move_failed');
    const hv = await api.actions.harvestMatureCrop({ position: c.position, replant: p.replant !== false });
    return isOk(hv) ? ok(hv) : failFrom(hv, 'harvest_failed');
  }
  if (act === 'sleep_in_bed' || act === 'sleep') {
    const b = p.position ? { found: true, position: p.position } : await api.sense.findUtilityBlock({ kind: 'bed', maxDistance: 24, onlyUnoccupied: true });
    if (!b?.found || !b.position) return fail('no_bed_found');
    const mv = await api.actions.moveNear({ position: b.position, distance: 2.2, timeoutMs: 8000 });
    if (!isOk(mv)) return failFrom(mv, 'bed_too_far');
    const sl = await api.actions.sleep({ position: b.position });
    return isOk(sl) ? ok(sl) : failFrom(sl, 'sleep_failed');
  }
  return fail(`unknown_sequence_action_${act}`);
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const rawSteps = Array.isArray(p.steps) ? p.steps : [];
  const steps = rawSteps.slice(0, 20);
  const droppedCount = Math.max(0, rawSteps.length - steps.length);
  if (steps.length === 0) {
    return { ok: false, outcome: 'failure', reason: 'invalid_sequence', detail: 'steps 不能为空' };
  }
  const stopOnFailure = p.stopOnFailure !== false;
  const stepResults = [];
  let completedSteps = 0;

  for (let i = 0; i < steps.length; i++) {
    if (api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', completedSteps, totalSteps: steps.length, failedStepIndex: i, stepResults };
    }
    const s = steps[i] && typeof steps[i] === 'object' ? steps[i] : {};
    const action = String(s.action ?? s.name ?? s.behavior ?? s.type ?? '').trim();
    let sParams = s.params && typeof s.params === 'object' && !Array.isArray(s.params) ? s.params : null;
    if (!sParams) {
      const flat = {};
      for (const k of Object.keys(s)) {
        if (k !== 'action' && k !== 'name' && k !== 'behavior' && k !== 'type') flat[k] = s[k];
      }
      sParams = flat;
    }
    const res = await execStep(api, action, sParams);
    stepResults.push({
      stepIndex: i,
      action,
      ok: isOk(res),
      ...(res.reason ? { reason: res.reason } : {}),
      ...(typeof res.detail === 'string' && res.detail !== '' ? { detail: res.detail } : {}),
      ...(typeof res.placed === 'number' ? { placed: res.placed } : {}),
      ...(res.placedDoor ? { placedDoor: true } : {}),
    });
    if (isOk(res)) {
      completedSteps += 1;
    } else if (stopOnFailure) {
      return {
        ok: false,
        outcome: 'failure',
        status: completedSteps > 0 ? 'partial_sequence' : 'sequence_failed',
        completedSteps,
        totalSteps: steps.length,
        failedStepIndex: i,
        failedAction: action,
        reason: res.reason || 'step_failed',
        ...(typeof res.detail === 'string' && res.detail !== '' ? { detail: res.detail } : {}),
        stepResults,
      };
    }
  }

  return {
    ok: completedSteps === steps.length,
    outcome: completedSteps === steps.length ? 'success' : 'failure',
    status: completedSteps === steps.length ? 'sequence_completed' : 'partial_sequence',
    completedSteps,
    totalSteps: steps.length,
    ...(droppedCount > 0 ? { truncated: true, droppedCount } : {}),
    stepResults,
  };
}
