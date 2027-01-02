export const meta = {
  name: 'gather',
  description: '在自主活动半径内持续采集自然资源（优先原木与常见矿石、自动工具切换与升级、采后拾取掉落物、无路脱坑）。',
  params: {
    blockName: {
      type: 'string',
      default: '',
      description: '目标方块名（如 oak_log；留空表示自动优先采集原木与矿石等天然资源）',
    },
    blockNames: {
      type: 'array',
      description: '可选：候选方块名数组',
    },
    targetCount: {
      type: 'number',
      default: 0,
      description: '目标采集数量；0 表示持续采集模式直至停下或背包空位不足',
    },
    maxDistance: {
      type: 'number',
      default: 24,
      description: '单次搜索半径（格，4–32，默认 24）',
    },
    reachDistance: {
      type: 'number',
      default: 2.5,
      description: '挖掘前靠近距离（格，1–4.5，默认 2.5）',
    },
    pollIntervalMs: {
      type: 'number',
      default: 250,
      description: '两次采集循环之间的等待间隔（毫秒）',
    },
    autoCollectDrops: {
      type: 'boolean',
      default: true,
      description: '默认 true：每轮挖掘后顺手拾取附近掉落物',
    },
    autoUpgradeTools: {
      type: 'boolean',
      default: true,
      description: '默认 true：材料与工作台条件满足时自动尝试合成或升级工具',
    },
    minEmptySlots: {
      type: 'number',
      default: 2,
      description: '背包空位低于该值时自动停止采集（默认 2）',
    },
    finishTree: {
      type: 'boolean',
      default: true,
      description: '默认 true：已开始采集的自然树即便到达目标数也尽量砍完防浮空',
    },
  },
};

const ok = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const fl = Math.floor, fin = Number.isFinite, arr = Array.isArray, fn = (o, k) => typeof o?.[k] === 'function';
const d3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const eyeD = (s, b) => Math.hypot(b.x + 0.5 - s.x, b.y + 0.5 - (s.y + 1.62), b.z + 0.5 - s.z);
const okP = (p) => Boolean(p) && fin(p.x) && fin(p.y) && fin(p.z);
const posK = (p) => (okP(p) ? `${fl(p.x)},${fl(p.y)},${fl(p.z)}` : null);
const normP = (p) => ({ x: fl(p.x), y: fl(p.y), z: fl(p.z) });
const secK = (p) => `${fl(p.x / 12)},${fl(p.z / 12)}`;
const ICE = new Set(['ice', 'frosted_ice', 'packed_ice', 'blue_ice']);
const PROT = new Set(['protected_player_structure', 'protected_zone', 'functional_anchor', 'artificial_building']);
const FOOT = new Set(['footing_protected', 'footing_support']);
const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1], [0.707, 0.707], [-0.707, 0.707], [-0.707, -0.707], [0.707, -0.707]];
const MAX_HOPS = 4, CARD = DIRS.slice(0, 4);
const topP = (p, y = p.y + 1) => ({ x: p.x + 0.5, y, z: p.z + 0.5 });
const isIce = (n) => typeof n === 'string' && ICE.has(n.trim().toLowerCase());
const isLog = (n) => typeof n === 'string' && !n.trim().toLowerCase().startsWith('stripped_') && /_(log|stem)$/.test(n.trim().toLowerCase());
const isLeaf = (n) => { const s = typeof n === 'string' ? n.trim().toLowerCase() : ''; return Boolean(s) && (s.endsWith('_leaves') || s === 'azalea' || s === 'flowering_azalea' || s === 'mangrove_roots' || s === 'vine' || s === 'moss_carpet'); };
const hDist = (s, b) => Math.hypot(b.x + 0.5 - s.x, b.z + 0.5 - s.z);
const WGEN = /^(trees?|wood|logs?|timber|原木|木头|木材|树|树木|树林)$/;
const SP_LIST = 'oak birch spruce jungle acacia dark_oak mangrove cherry pale_oak'.split(' ');
const LOGS = SP_LIST.map((s) => `${s}_log`).concat('crimson_stem', 'warped_stem');
const isTreeSpec = (s) => { const n = typeof s === 'string' ? s.trim().toLowerCase() : ''; return Boolean(n) && !n.startsWith('stripped_') && (/_(log|stem)$/.test(n) || SP_LIST.includes(n) || n === 'crimson' || n === 'warped'); };

function footAt(p) {
  if (!okP(p)) return [];
  const hw = 0.3 - 1e-6, x0 = fl(p.x - hw), x1 = fl(p.x + hw), z0 = fl(p.z - hw), z1 = fl(p.z + hw), ys = [fl(p.y + 1e-5) - 1], out = [];
  if (p.y - fl(p.y) > 0.15) ys.push(fl(p.y));
  for (const y of ys) for (let x = x0; x <= x1; x += 1) for (let z = z0; z <= z1; z += 1) out.push({ x, y, z });
  return out;
}
const isFoot = (sp, p) => { const k = posK(p); return k !== null && footAt(sp).some((c) => posK(c) === k); };

function toolSig(inv, v, crafted) {
  const held = typeof v?.heldItem?.name === 'string' ? v.heldItem.name : '';
  const list = arr(inv?.tools) ? inv.tools.map((t) => (typeof t === 'string' ? t : t?.name ?? '')).filter(Boolean).sort().join(',') : '';
  return `${crafted.join(',')}|${held}|${list}`;
}

function mergeExcl(perm, fail, foot, extra) {
  const m = new Map();
  for (const c of foot) { const k = posK(c); if (k && !m.has(k)) m.set(k, c); }
  if (extra) for (const [k, p] of extra) if (!m.has(k)) m.set(k, p);
  for (const [k, e] of fail) if (!m.has(k)) m.set(k, e.pos);
  for (const [k, p] of perm) if (!m.has(k)) m.set(k, p);
  return Array.from(m.values());
}

let noteAt = 0;
const getV = (api) => (fn(api.sense, 'vitals') ? api.sense.vitals() : Promise.resolve(null));
const note = async (api, label, force = false) => { const t = Date.now(); if ((!force && t - noteAt < 900) || !fn(api.actions, 'noteProgress')) return; noteAt = t; try { await api.actions.noteProgress({ label }); } catch {} };
const getSocial = async (api, d) => { if (!fn(api.sense, 'socialContext')) return null; try { return await api.sense.socialContext({ maxDistance: d }); } catch { return null; } };
const isPlayerMine = (sc, p) => Boolean(p && arr(sc?.activePlayerMiningBlocks) && sc.activePlayerMiningBlocks.some((m) => okP(m) && fl(m.x) === fl(p.x) && fl(m.y) === fl(p.y) && fl(m.z) === fl(p.z)));
const inDeathZ = (sc, p) => Boolean(p && arr(sc?.deathDropExclusionZones) && sc.deathDropExclusionZones.some((z) => okP(z) && d3(p, z) <= (fin(z.radius) && z.radius > 0 ? z.radius : 6)));

async function checkCombat(api) {
  const { sense: S, actions: A } = api;
  if (!fn(S, 'combatReadiness') || !fn(A, 'combatAssist')) return 'ok';
  const cr = await S.combatReadiness({}); if (api.aborted) return 'aborted';
  if (!cr?.shouldInterject) return 'ok';
  const ar = await A.combatAssist({ maxDurationMs: 9500 }); if (api.aborted) return 'aborted';
  if (ar?.outcome && ar.outcome !== 'noop') { await api.sleep(150); return api.aborted ? 'aborted' : 'interjected'; }
  return 'combat_noop';
}

async function moveTo(api, pos, distance, timeoutMs, optional = false, exactY = false, extra = null) {
  const v = await getV(api);
  const strict = Boolean(extra?.strict);
  if (v?.position) {
    const hd = Math.hypot(v.position.x - pos.x, v.position.z - pos.z);
    const dy = Math.abs(v.position.y - pos.y);
    if (exactY) {
      if (hd <= Math.max(0.35, distance) && dy <= 0.35) return { ok: true, outcome: 'success' };
    } else if (strict) {
      if (d3(v.position, pos) <= distance) return { ok: true, outcome: 'success' };
    } else if (d3(v.position, pos) <= distance + 0.5) {
      return { ok: true, outcome: 'success' };
    }
  }
  let r;
  try {
    r = await api.actions.moveNear({
      position: pos,
      distance,
      timeoutMs,
      ...(optional ? { optional: true } : {}),
      ...(exactY ? { exactY: true } : {}),
      ...(fin(extra?.verticalTolerance) ? { verticalTolerance: extra.verticalTolerance } : {}),
    });
  } finally { if (!api.aborted) try { await api.actions.stopMove(); } catch {} }
  return r ?? { ok: false, outcome: 'failure', reason: 'move_failed' };
}

async function clearLeafAt(api, pos) {
  if (api.aborted || !fn(api.sense, 'inspectBlock') || !fn(api.actions, 'dig')) return false;
  try {
    const blk = await api.sense.inspectBlock({ position: pos });
    if (api.aborted || !blk?.found || !isLeaf(blk.name)) return false;
    const dr = await api.actions.dig({ position: pos, blockName: blk.name, autoEquipTool: false });
    return ok(dr);
  } catch { return false; }
}

async function clearStepHeadroom(api, fromPos, targetBlock) {
  if (api.aborted || !fn(api.sense, 'inspectBlock')) return;
  const cells = [];
  if (okP(fromPos)) cells.push({ x: fl(fromPos.x), y: fl(fromPos.y) + 2, z: fl(fromPos.z) });
  if (okP(targetBlock)) {
    const bx = fl(targetBlock.x), by = fl(targetBlock.y), bz = fl(targetBlock.z);
    cells.push({ x: bx, y: by + 1, z: bz }, { x: bx, y: by + 2, z: bz }, { x: bx, y: by + 3, z: bz });
  }
  const seen = new Set();
  for (const c of cells) {
    if (api.aborted) return;
    const k = posK(c);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    await clearLeafAt(api, c);
  }
}

async function stepAside(api, pos, yPos, forceMove = false) {
  const isOff = async () => {
    const cur = (await getV(api))?.position ?? null;
    return Boolean(cur) && !isFoot(cur, pos);
  };
  if (!forceMove && (await isOff())) return true;
  if (fn(api.sense, 'findSafeSpot')) {
    const sp = await api.sense.findSafeSpot({ around: pos, minRadius: 1.5, maxRadius: 3.5, avoidSelfRadius: 0.9, maxYDelta: 5, requireAirFeet: true });
    if (api.aborted) return false;
    if (sp?.found && sp.position) {
      await moveTo(api, sp.position, 0.4, 5000, true, false, { strict: true, verticalTolerance: 3 });
      if (api.aborted) return false;
      if (await isOff()) return true;
    }
  }
  const sy = fin(yPos) ? fl(yPos) : pos.y;
  const offsets = [[2, 0, 0.6], [0, 2, 0.6], [-2, 0, 0.6], [0, -2, 0.6], [1, 1, 0.3], [-1, 1, 0.3], [-1, -1, 0.3], [1, -1, 0.3], [1, 0, 0.15], [0, 1, 0.15], [-1, 0, 0.15], [0, -1, 0.15]];
  for (const [dx, dz, dist] of offsets) {
    if (api.aborted) return false;
    await moveTo(api, { x: pos.x + dx + 0.5, y: sy, z: pos.z + dz + 0.5 }, dist, 4000, true, false, { strict: true, verticalTolerance: 3 });
    if (api.aborted) return false;
    if (await isOff()) return true;
  }
  if (fn(api.sense, 'inspectBlock')) {
    for (const [dx, dz] of CARD) {
      if (api.aborted) return false;
      const c1 = await clearLeafAt(api, { x: pos.x + dx, y: sy + 1, z: pos.z + dz });
      const c2 = await clearLeafAt(api, { x: pos.x + dx, y: sy + 2, z: pos.z + dz });
      if (!c1 && !c2) continue;
      await moveTo(api, { x: pos.x + dx + 0.5, y: sy, z: pos.z + dz + 0.5 }, 0.15, 4000, true, false, { strict: true, verticalTolerance: 3 });
      if (api.aborted) return false;
      if (await isOff()) return true;
    }
  }
  return await isOff();
}

const normDrop = (p) => { const f = p.y - fl(p.y); return { x: p.x, y: f > 0.01 && f < 0.9 ? fl(p.y) : p.y, z: p.z }; };

async function collectDrops(api, maxItems, maxDist = 7) {
  const S = api.sense;
  if (!fn(S, 'findEntity')) return 0;
  let picked = 0;
  const seenK = new Set(), failH = new Set(), triedH = new Set();
  const skip = (e, k, sc) => (e.handle && (failH.has(e.handle) || triedH.has(e.handle))) || (!e.handle && k && seenK.has(k)) || inDeathZ(sc, e.position);
  const checkStillPresent = async (handle) => {
    if (!handle) return { still: false, entity: null };
    if (fn(S, 'observe')) {
      try {
        const post = await S.observe({ radius: maxDist, includeBlocks: false });
        if (api.aborted) return { still: false, entity: null };
        const ent = arr(post?.entities) ? post.entities.find((e) => e?.handle === handle) : null;
        return { still: Boolean(ent), entity: ent || null };
      } catch {}
    }
    if (fn(S, 'findEntity')) {
      try {
        const fe = await S.findEntity({ kind: 'item', maxDistance: maxDist });
        if (api.aborted) return { still: false, entity: null };
        if (fe?.found && fe.handle === handle) return { still: true, entity: fe };
        return { still: false, entity: null };
      } catch {}
    }
    return { still: false, entity: null };
  };
  for (let i = 0; i < maxItems && !api.aborted; i += 1) {
    const sc = await getSocial(api, Math.max(16, maxDist)); if (api.aborted) break;
    const sp0 = (await getV(api))?.position ?? null; if (api.aborted) break;
    let drop = null, dK = null;
    const d0 = await S.findEntity({ kind: 'item', maxDistance: maxDist }); if (api.aborted) break;
    const d0Ok = Boolean(d0?.found && d0.position && !skip(d0, posK(d0.position), sc));
    if (d0Ok && (!sp0 || Math.abs(d0.position.y - sp0.y) <= 2 || !fn(S, 'observe'))) { drop = d0; dK = posK(d0.position); }
    else if (fn(S, 'observe')) {
      const obs = await S.observe({ radius: maxDist, includeBlocks: false }); if (api.aborted) break;
      const sp = obs?.vitals?.position ?? obs?.position ?? sp0, list = [];
      for (const e of arr(obs?.entities) ? obs.entities : []) {
        if (e?.category !== 'item' || !e.position) continue;
        const k = posK(e.position), d = typeof e.distance === 'number' ? e.distance : (sp ? d3(sp, e.position) : 0), dy = sp ? Math.abs(e.position.y - sp.y) : 0;
        if (d <= maxDist && !skip(e, k, sc)) list.push({ e, k, s: d + (dy > 2 ? 100 + dy * 4 : 0) });
      }
      list.sort((a, b) => a.s - b.s);
      if (list.length > 0) { drop = list[0].e; dK = list[0].k; } else if (d0Ok) { drop = d0; dK = posK(d0.position); }
    } else if (d0Ok) { drop = d0; dK = posK(d0.position); }
    if (!drop?.position) break;
    if (!ok(await moveTo(api, normDrop(drop.position), 0.5, 4000, false, false, { strict: true, verticalTolerance: 1.5 }))) {
      if (api.aborted) break;
      if (drop.handle) failH.add(drop.handle); else if (dK) seenK.add(dK);
      continue;
    }
    if (api.aborted) break;
    await api.sleep(200);
    if (api.aborted) break;
    let check = await checkStillPresent(drop.handle);
    if (api.aborted) break;
    if (check.still) {
      const retryPos = normDrop(check.entity?.position ?? drop.position);
      await moveTo(api, retryPos, 0.35, 2500, false, false, { strict: true, verticalTolerance: 1.5 });
      if (api.aborted) break;
      await api.sleep(260);
      if (api.aborted) break;
      check = await checkStillPresent(drop.handle);
      if (api.aborted) break;
    }
    if (check.still) {
      if (drop.handle) failH.add(drop.handle);
      else if (dK) seenK.add(dK);
      continue;
    }
    if (drop.handle) triedH.add(drop.handle);
    else if (dK) seenK.add(dK);
    picked += 1;
  }
  return picked;
}

async function sectorRoam(api, selfPos, seenSec, roam, pollMs = 250) {
  const S = api.sense;
  if (!selfPos || !fn(api.actions, 'moveNear')) return false;
  seenSec.add(secK(selfPos));
  const hopD = 16 + (roam.hops % 3) * 4;
  let spot = null, sK = null;
  for (let pass = 0; pass < 2 && !spot; pass += 1) {
    const d = pass === 0 ? hopD : 16;
    for (let i = 0; i < DIRS.length; i += 1) {
      const idx = (roam.bearing + i) % DIRS.length, [dx, dz] = DIRS[idx];
      let cand = { x: selfPos.x + dx * d, y: selfPos.y, z: selfPos.z + dz * d };
      if (pass === 0 && seenSec.has(secK(cand))) continue;
      if (fn(S, 'findSafeSpot')) { const sp = await S.findSafeSpot({ around: cand, minRadius: 0, maxRadius: 6, avoidSelfRadius: 3, requireAirFeet: true, requireLineOfSight: false }); if (api.aborted) return false; if (!sp?.found || !sp.position) continue; cand = sp.position; }
      const k = secK(cand);
      if ((pass === 0 && seenSec.has(k)) || d3(selfPos, cand) < 3) continue;
      spot = cand; sK = k; roam.bearing = (idx + 1) % DIRS.length; break;
    }
  }
  roam.hops += 1;
  if (!spot) { await api.sleep(Math.max(pollMs, 120)); return false; }
  seenSec.add(sK);
  const mv = await moveTo(api, spot, 2.0, 8000, true); if (api.aborted) return false;
  const after = (await getV(api))?.position ?? selfPos; seenSec.add(secK(after));
  const moved = ok(mv) || d3(selfPos, after) >= 2;
  if (moved) await note(api, `gather_roam_${roam.hops}`, true);
  return moved;
}

async function upgradeTool(api) {
  const { sense: S, actions: A } = api;
  if (!fn(S, 'inventory') || !fn(A, 'craft')) return { crafted: false };
  const inv = await S.inventory({ tableSearchRadius: 12 }), plan = inv?.recommendedToolUpgrade;
  if (!plan || plan.action !== 'craft_tool') return { crafted: false };
  if (!plan.needsCraftingTable) { const r = await A.craft({ itemName: plan.targetItem, count: 1, autoExpandBase: true }); return { crafted: ok(r), itemName: plan.targetItem }; }
  let tblPos = null, temp = false;
  if (fn(S, 'findUtilityBlock')) { const t = await S.findUtilityBlock({ kind: 'crafting_table', maxDistance: 48, includeBaseAnchor: true }); if (t?.found && t.position) tblPos = t.position; }
  if (!tblPos && (plan.canCraftNowWithTable || plan.hasCraftingTableInInventory) && fn(S, 'findSafeSpot')) {
    const hasT = plan.hasCraftingTableInInventory || ok(await A.craft({ itemName: 'crafting_table', count: 1, autoExpandBase: true }));
    if (hasT && !api.aborted) {
      const v = await getV(api), sp = v?.position ? await S.findSafeSpot({ around: v.position, minRadius: 1, maxRadius: 3, avoidSelfRadius: 1.2, maxYDelta: 2, seed: 5 }) : null;
      if (sp?.found && sp.position && ok(await moveTo(api, sp.position, 2.5, 8000)) && !api.aborted) { const pl = await A.place({ position: sp.position, itemName: 'crafting_table' }); if (ok(pl)) { tblPos = pl?.position ?? sp.position; temp = true; } }
    }
  }
  try {
    if (!tblPos || api.aborted || !ok(await moveTo(api, tblPos, 2.5, 10000)) || api.aborted) return { crafted: false };
    const r = await A.craft({ itemName: plan.targetItem, count: 1, autoExpandBase: true, tablePos: tblPos });
    return { crafted: ok(r), itemName: plan.targetItem };
  } finally { if (!api.aborted && temp && tblPos && fn(A, 'reclaimUtility')) try { await A.reclaimUtility({ position: tblPos, kind: 'crafting_table' }); } catch {} }
}

async function harvestTree(api, tree, o) {
  const { sense: S, actions: A } = api, { rD, tC, finT, aD, aT, mS, pEx, fEx, st } = o;
  const logs = arr(tree?.logs) ? tree.logs : [];
  if (logs.length === 0) return { got: 0, sr: null, ab: false, fails: [] };
  const initSc = await getSocial(api, 24);
  if (api.aborted) return { got: 0, sr: 'aborted', ab: true, fails: [] };

  const dug = new Set(), scaff = [], fails = [];
  let didSc = false, got = 0, sr = null, cbAt = 0, sc = initSc, scAt = Date.now();
  const ab = () => ({ got, sr: 'aborted', ab: true, fails });

  let elig = 0;
  for (const l of logs) {
    const k = posK(l);
    if (!k || pEx.has(k) || fEx.has(k)) continue;
    if (isPlayerMine(initSc, l)) { st.sawMY = true; continue; }
    elig += 1;
  }
  if (elig === 0) return { got: 0, sr: st.sawMY ? 'player_mining_yield' : null, ab: false, fails };

  const doDig = (l) => A.dig({ position: l, blockName: l.name ?? tree.logName, autoEquipTool: true, clearOccludingLeaves: true });
  const undug = (y0 = -Infinity, y1 = Infinity) => logs.filter((l) => { const k = posK(l); return k && !dug.has(k) && !pEx.has(k) && l.y >= y0 && l.y <= y1; });
  const logApproach = (l, sp) => {
    const sy = sp ? fl(sp.y) : tree.minY;
    const targetY = l.y > sy + 1 ? sy : l.y;
    const high = l.y - sy >= 3;
    return { pos: { x: l.x + 0.5, y: targetY, z: l.z + 0.5 }, dist: high ? Math.min(rD, 1.2) : Math.min(rD, 2.0), high };
  };
  const digLog = async (l, x = {}) => {
    if (api.aborted) return 'aborted';
    if (!x.forceFinish) {
      if (!finT && tC > 0 && st.g >= tC) { sr = 'completed'; return 'stop'; }
      const now = Date.now();
      if (now - cbAt >= 450) { cbAt = now; if ((await checkCombat(api)) === 'aborted') return 'aborted'; }
      if (!finT && got > 0 && got % 4 === 0 && fn(S, 'inventory')) {
        const inv = await S.inventory(); if (api.aborted) return 'aborted';
        if (inv?.readable && inv.emptySlots < mS) { sr = 'inventory_low'; return 'stop'; }
      }
      if (Date.now() - scAt >= 350) { sc = await getSocial(api, 16); scAt = Date.now(); if (api.aborted) return 'aborted'; }
      if (isPlayerMine(sc, l)) { st.sawMY = true; return 'yield'; }
    }

    let sp = (await getV(api))?.position ?? null; if (api.aborted) return 'aborted';
    if (sp && isFoot(sp, l)) return 'footing';
    const highGround = Boolean(!x.onP && sp && l.y - fl(sp.y) >= 3 && hDist(sp, l) > 1.75);
    if ((sp ? eyeD(sp, l) : Infinity) > (x.maxR ?? 4.3) || highGround) {
      if (x.onP) return 'out_of_reach';
      const ap = logApproach(l, sp);
      const wantD = x.mD !== undefined ? Math.min(x.mD, ap.dist) : ap.dist;
      const mv = await moveTo(api, ap.pos, wantD, 8000, false, false, { verticalTolerance: 2, strict: ap.high }); if (api.aborted) return 'aborted';
      sp = (await getV(api))?.position ?? null; if (api.aborted) return 'aborted';
      if (sp && isFoot(sp, l)) return 'footing';
      if (!ok(mv) && (sp ? eyeD(sp, l) : Infinity) > 4.6) return mv?.reason === 'recovering' ? 'recovering' : 'unreachable';
    }

    let dr = await doDig(l); if (api.aborted) return 'aborted';
    if (dr?.reason === 'recovering') { await api.sleep(300); if (api.aborted) return 'aborted'; dr = await doDig(l); if (api.aborted) return 'aborted'; }
    if (!ok(dr) && !x.onP && (dr?.reason === 'line_of_sight_blocked' || dr?.reason === 'out_of_reach' || String(dr?.reason ?? '').includes('太远'))) {
      sp = (await getV(api))?.position ?? sp;
      if (sp) {
        await clearLeafAt(api, { x: l.x, y: l.y - 1, z: l.z });
        await clearLeafAt(api, { x: fl(sp.x), y: fl(sp.y) + 2, z: fl(sp.z) });
        if (api.aborted) return 'aborted';
        const ap2 = logApproach(l, sp);
        await moveTo(api, ap2.pos, 1.0, 6000, true, false, { verticalTolerance: 2, strict: true });
        if (api.aborted) return 'aborted';
        sp = (await getV(api))?.position ?? sp;
        if (sp && isFoot(sp, l)) return 'footing';
        dr = await doDig(l); if (api.aborted) return 'aborted';
      }
    }
    if (!ok(dr) && dr?.reason === 'insufficient_tool_tier' && aT) {
      const up = await upgradeTool(api); if (api.aborted) return 'aborted';
      if (up.crafted && up.itemName) { st.t.push(up.itemName); dr = await doDig(l); if (api.aborted) return 'aborted'; }
    }
    if (ok(dr)) { const k = posK(l); if (k) dug.add(k); st.g += 1; got += 1; await note(api, 'fell_tree'); return 'ok'; }
    const rs = dr?.reason ?? 'dig_failed', k = posK(l);
    if (PROT.has(rs)) { if (k) pEx.set(k, normP(l)); return 'protected'; }
    if (FOOT.has(rs)) return 'footing';
    fails.push({ pos: normP(l), reason: rs });
    if (rs === 'insufficient_tool_tier') { sr = rs; for (const rem of undug()) fails.push({ pos: normP(rem), reason: rs }); return 'stop'; }
    return rs;
  };
  const digAll = async (list, x) => { for (const l of list) { if (api.aborted || sr) break; if ((await digLog(l, x)) === 'aborted') return false; } return !api.aborted; };

  const pillarCut = async (rem, anch, useSt) => {
    if (rem.length === 0 || api.aborted || sr || !fn(A, 'pillarScaffold')) return;
    let v = await getV(api); if (api.aborted) return;
    const gY0 = v?.position ? fl(v.position.y) : (anch ?? rem[0]).y;
    const sorted0 = [...rem].sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
    const groundReachable = sorted0.filter((l) => l.y <= gY0 + 4);
    if (groundReachable.length > 0) {
      await digAll(groundReachable, { mD: 1.1 });
      if (api.aborted || sr) return;
    }
    for (let pRound = 0; pRound < 2 && !api.aborted && !sr; pRound += 1) {
      const still = sorted0.filter((l) => !dug.has(posK(l)) && !pEx.has(posK(l)));
      if (still.length === 0) return;
      const maxY = Math.max(...still.map((l) => l.y));
      v = await getV(api); if (api.aborted) return;
      const cands = [];
      const seenC = new Set();
      const pushCand = (c) => { const ck = `${fl(c.x)},${fl(c.y)},${fl(c.z)}`; if (!seenC.has(ck)) { seenC.add(ck); cands.push(c); } };
      if (pRound === 0 && useSt && anch && !dug.has(posK(anch))) pushCand({ ...topP(anch), exactY: true, stump: anch });
      const base = pRound === 0 ? (anch ?? still[0]) : still[0];
      const gY = v?.position ? fl(v.position.y) : base.y;
      if (pRound > 0 || Math.hypot(still[0].x - base.x, still[0].z - base.z) > 1.5) {
        pushCand({ x: still[0].x + 0.5, y: gY, z: still[0].z + 0.5, exactY: false });
        for (const [dx, dz] of CARD) pushCand({ x: still[0].x + dx + 0.5, y: gY, z: still[0].z + dz + 0.5, exactY: false });
      }
      for (const [dx, dz] of CARD) pushCand({ x: base.x + dx + 0.5, y: gY, z: base.z + dz + 0.5, exactY: false });
      for (const spot of cands) {
        if (api.aborted) break;
        if (spot.stump) await clearStepHeadroom(api, v?.position ?? null, spot.stump);
        if (api.aborted) return;
        if (!ok(await moveTo(api, spot, spot.exactY ? 0.55 : 0.7, 7000, true, spot.exactY, { verticalTolerance: 2 }))) continue;
        if (api.aborted) return;
        v = await getV(api); if (api.aborted) return;
        const curY = v?.position ? fl(v.position.y) : spot.y;
        if (maxY <= curY + 4) break;
        const pr = await A.pillarScaffold({ count: Math.max(1, Math.min(3, Math.ceil(maxY - (curY + 4)))), maxHeightDelta: 3, allowCheapFromInventory: true, clearLeaves: true });
        if (arr(pr?.placedPositions) && pr.placedPositions.length > 0) { didSc = true; scaff.push(...pr.placedPositions); }
        if (api.aborted) return;
        if (pr?.ok || (pr?.heightGained ?? 0) > 0 || pr?.reason !== 'ceiling_blocked') break;
      }
      const beforeRoundGot = got;
      if (!api.aborted) await digAll(still.filter((l) => !dug.has(posK(l))).sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z), { onP: true, maxR: 5.1 });
      if (got === beforeRoundGot) break;
    }
  };

  const reclaimScaffLoop = async (initialList) => {
    if (!fn(A, 'reclaimScaffolds')) return;
    const offScaff = async (list) => { if (!list.length) return false; let top = list[0], minY = top.y; for (const q of list) { if (q.y > top.y) top = q; if (q.y < minY) minY = q.y; } return await stepAside(api, top, minY); };
    try {
      await offScaff(initialList);
      let remRes = !api.aborted
        ? await A.reclaimScaffolds(
            initialList.length > 0
              ? { positions: initialList, includeActive: true, onlyOrigin: 'tree', maxDistance: 14 }
              : { includeActive: true, onlyOrigin: 'tree', maxDistance: 14 },
          )
        : null;
      let rem = arr(remRes?.remainingPositions) ? remRes.remainingPositions : [];
      for (let round = 0; round < 3 && !api.aborted && rem.length > 0; round += 1) {
        let topR = rem[0], minY = topR.y;
        for (const q of rem) { if (q.y > topR.y) topR = q; if (q.y < minY) minY = q.y; }
        const curV = await getV(api);
        if (api.aborted) break;
        const onRem = Boolean(curV?.position && rem.some((p) => isFoot(curV.position, p)));
        if (onRem) {
          await stepAside(api, topR, minY);
        } else if (curV?.position && eyeD(curV.position, topR) > 4.5) {
          await moveTo(api, { x: topR.x + 0.5, y: minY, z: topR.z + 0.5 }, 3.0, 5000, true, false, { verticalTolerance: 3 });
        }
        if (api.aborted) break;
        remRes = await A.reclaimScaffolds({
          positions: rem,
          includeActive: true,
          onlyOrigin: 'tree',
          maxDistance: 14,
        });
        const nextRem = arr(remRes?.remainingPositions) ? remRes.remainingPositions : [];
        if ((remRes?.reclaimedCount ?? 0) === 0 && !onRem && nextRem.length === rem.length) break;
        rem = nextRem;
      }
    } catch {}
  };

  try {
    const baseY = tree.minY, topY = tree.maxY;
    const anch = (arr(tree.basePositions) && tree.basePositions[0]) || logs[0];
    const iv = await getV(api); if (api.aborted) return ab();
    const selfY = iv?.position ? fl(iv.position.y) : baseY;
    let strat = tree.strategy || 'ground';
    if (strat === 'ground' && !tree.partiallyFelled && topY - selfY >= 5 && undug(baseY, baseY).length > 0) {
      strat = 'leave_bottom_1';
    }

    if (strat === 'ground' || (strat === 'leave_bottom_1' && tree.partiallyFelled && baseY > selfY)) {
      const hi = tree.partiallyFelled && (tree.maxYRelativeToSelf ?? (topY - selfY)) >= 5;
      if (!(await digAll(hi ? undug(-Infinity, selfY + 4) : undug()))) return ab();
      const rem = undug(); if (rem.length > 0 && !sr) await pillarCut(rem, anch, false);
    } else if (strat === 'leave_bottom_1') {
      const stumps = undug(baseY, baseY);
      if (!(await digAll(undug(baseY + 1, baseY + 4)))) return ab();
      const top = undug(baseY + 5, Infinity).sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
      if (top.length > 0 && !sr && stumps.length > 0) {
        const s0 = stumps[0];
        const vPre = await getV(api); if (api.aborted) return ab();
        await clearStepHeadroom(api, vPre?.position ?? null, s0);
        if (api.aborted) return ab();
        const sOk = await moveTo(api, topP(s0), 0.55, 7000, false, true, { verticalTolerance: 2 });
        if (api.aborted) return ab();
        const vPost = await getV(api); if (api.aborted) return ab();
        const onStump = ok(sOk) || Boolean(vPost?.position && vPost.position.y >= s0.y + 0.7 && hDist(vPost.position, s0) <= 1.2);
        if (onStump && !(await digAll(top, { onP: true, maxR: 5.1 }))) return ab();
        const remT = undug(baseY + 1, Infinity); if (remT.length > 0 && !sr) await pillarCut(remT, s0, true);
      }
    } else if (strat === 'scaffold_pillar') {
      const keep = !tree.partiallyFelled && topY - selfY >= 9;
      if (!(await digAll(undug(keep ? baseY + 1 : baseY, selfY + 4)))) return ab();
      const rem = undug(baseY + 1, Infinity); if (rem.length > 0 && !sr) await pillarCut(rem, anch, keep);
    } else if (strat === 'spiral_2x2') {
      if (tree.height <= 5) { if (!(await digAll(undug(baseY + 1, Infinity).sort((a, b) => a.y - b.y)))) return ab(); }
      else {
        const bl = logs.filter((l) => l.y <= baseY + 1), bx = Math.min(...bl.map((l) => l.x)), bz = Math.min(...bl.map((l) => l.z));
        const cols = [{ x: bx, z: bz }, { x: bx + 1, z: bz }, { x: bx + 1, z: bz + 1 }, { x: bx, z: bz + 1 }];
        let sy = baseY, sI = 0;
        while (sy + 4 < topY && !api.aborted && !sr) {
          let col = cols[sI % 4];
          if (!logs.some((l) => l.x === col.x && l.y === sy && l.z === col.z)) { col = cols.find((c) => logs.some((l) => l.x === c.x && l.y === sy && l.z === c.z && !dug.has(posK(l)))); if (!col) break; }
          for (let hy = sy + 1; hy <= sy + 3 && !api.aborted && !sr; hy += 1) { const hl = logs.find((l) => l.x === col.x && l.y === hy && l.z === col.z); if (hl && !dug.has(posK(hl)) && (await digLog(hl, { maxR: 4.5 })) === 'aborted') return ab(); }
          if (api.aborted || sr) break;
          const mvR = await moveTo(api, topP(col, sy + 1), 0.7, 6000, false, true); if (api.aborted) return ab(); if (!ok(mvR)) break;
          sy += 1; sI += 1;
        }
        const ys=[];for(let y=sy;y<=topY;y++)ys.push(y);for(let y=Math.min(topY,sy-1);y>=baseY;y--)ys.push(y);
        for(const ly of ys){if(api.aborted||sr)break;const def=[];for(const l of undug(ly,ly)){if(api.aborted||sr)break;const r=await digLog(l,{maxR:5.1});if(r==='aborted')return ab();if(r==='footing')def.push(l);}
        if(def.length&&!api.aborted&&!sr){const low=ly>baseY?undug(ly-1,ly-1)[0]:null;if(low)await moveTo(api,topP(low),0.7,5000,true,true);else await stepAside(api,def[0]);if(api.aborted||!(await digAll(def,{maxR:5.1})))return ab();}}
        const rem = undug(); if (rem.length > 0 && !sr) await pillarCut(rem, anch, false);
      }
    }
  } finally {
    if (!api.aborted && (didSc || scaff.length > 0) && fn(A, 'reclaimScaffolds')) {
      await reclaimScaffLoop(scaff);
    }
  }
  if (api.aborted) return ab();
  const allowFinishClean = sr !== 'insufficient_tool_tier' && (finT || !sr);
  if (allowFinishClean) {
    for (const s0 of undug(tree.minY, tree.minY)) {
      if (api.aborted) return ab();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const r = await digLog(s0, { forceFinish: finT, mD: 1.5 });
        if (r === 'aborted') return ab();
        if (r === 'ok' || r === 'protected' || r === 'stop') break;
        if (r === 'footing') {
          await stepAside(api, s0, undefined, true);
          if (api.aborted) return ab();
          continue;
        }
        break;
      }
    }
    if (finT) {
      const leftover = undug(tree.minY + 1, Infinity).sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
      if (leftover.length > 0) {
        const curV = await getV(api);
        const curSelfY = curV?.position ? fl(curV.position.y) : tree.minY;
        const hasHighLeftover = leftover.some((l) => l.y > curSelfY + 4);
        if (hasHighLeftover) {
          const scaffCountBefore = scaff.length;
          const anchLeft = (arr(tree.basePositions) && tree.basePositions[0]) || logs[0];
          try {
            await pillarCut(leftover, anchLeft, false);
          } finally {
            if (!api.aborted && scaff.length > scaffCountBefore) {
              await reclaimScaffLoop(scaff.slice(scaffCountBefore));
            }
          }
        } else {
          for (const l of leftover) {
            if (api.aborted || sr === 'insufficient_tool_tier') break;
            const r = await digLog(l, { forceFinish: true, mD: 1.0 });
            if (r === 'aborted') return ab();
          }
        }
      }
    }
  }
  if (!api.aborted && aD && got > 0 && fn(api.sense, 'findEntity')) {
    const treeH = fin(tree.maxY) && fin(tree.minY) ? tree.maxY - tree.minY : got;
    await api.sleep(treeH >= 5 ? 550 : 480);
    if (!api.aborted) st.p += await collectDrops(api, Math.min(20, Math.max(8, got + 2)), 10);
    if (treeH >= 5 && !api.aborted) {
      await api.sleep(350);
      if (!api.aborted) st.p += await collectDrops(api, 6, 10);
    }
  }
  return { got, sr, ab: Boolean(api.aborted), fails };
}

export async function run(api, params) {
  const { sense: S, actions: A } = api, P = params || {};
  const rB = ([P.blockName, P.targetName, P.target, P.targetKind].find(v => typeof v === 'string' && v.trim()) || '').trim();
  const anyW = WGEN.test(rB.toLowerCase()), bN = anyW ? '' : rB;
  const rA = P.blockNames ?? P.blockTypes ?? P.prefer;
  const b0 = arr(rA) ? rA.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()) : [];
  const bNs = anyW && !b0.length ? LOGS : b0.flatMap(s => WGEN.test(s.toLowerCase()) ? LOGS : [s]);
  const rT = P.targetCount > 0 ? P.targetCount : (P.count ?? P.maxCount ?? P.targetCount), tC = rT > 0 ? fl(Number(rT)) : 0;
  const maxD = Math.max(4, Math.min(32, Number(P.maxDistance ?? P.radius) || 24)), rD = Math.max(1, Math.min(4.5, Number(P.reachDistance ?? 2.5)));
  const pollMs = Math.max(20, Math.min(3000, Number(P.pollIntervalMs ?? 250)));
  const aD = P.autoCollectDrops !== false, aT = P.autoUpgradeTools !== false, finT = P.finishTree !== false, aC = P.allowCombatAssist !== false;
  const mS = Math.max(0, Math.min(36, fl(Number(P.minEmptySlots ?? (tC > 0 ? 0 : 2)))));
  const natOnly = !bN && !bNs.length, wantsLog = natOnly || anyW || isTreeSpec(bN) || bNs.some(isTreeSpec);
  const expLog = anyW || (!natOnly && ((bN && isTreeSpec(bN)) || (bNs.length > 0 && bNs.every(isTreeSpec))));
  const reqSp = !anyW && bN && isTreeSpec(bN) ? bN : (!anyW && bNs.length === 1 && isTreeSpec(bNs[0]) ? bNs[0] : null);

  const pEx = new Map(), fEx = new Map(), mEx = new Map(), seenSec = new Set();
  const roam = { hops: 0, bearing: 0 }, st = { g: 0, p: 0, t: [], sawMY: false };
  let fails = 0, mvF = 0, lastEsc = -Infinity, skips = 0, dryPolls = 0, sawProt = false, lastSig = '', stopR = 'completed';
  const ab = () => ({ ok: st.g > 0, outcome: 'aborted', reason: 'aborted', gathered: st.g, pickedDrops: st.p, craftedTools: st.t });
  const addP = (p) => { const k = posK(p); if (k) pEx.set(k, normP(p)); };
  const addF = (p, reason) => { const k = posK(p); if (k) fEx.set(k, { pos: normP(p), reason, sig: lastSig }); };
  const scanArgs = (mMap = null) => {
    const ex = mergeExcl(pEx, fEx, [], mMap);
    return { ...(reqSp ? { species: reqSp } : {}), maxDistance: Math.min(24, maxD), maxDy: 14, ...(ex.length > 0 ? { excludePositions: ex } : {}) };
  };
  const exhaust = async (sp, defR) => {
    if (st.sawMY) { stopR = 'player_mining_yield'; return 'break'; }
    if (roam.hops === 0 && dryPolls < 2) { dryPolls += 1; await api.sleep(Math.max(pollMs, 160)); return api.aborted ? 'aborted' : 'continue'; }
    if (roam.hops < MAX_HOPS && sp) {
      await sectorRoam(api, sp, seenSec, roam, pollMs); if (api.aborted) return 'aborted';
      for (const [k, v] of fEx) if (v.reason !== 'insufficient_tool_tier' || v.sig !== lastSig) fEx.delete(k);
      mEx.clear(); fails = 0; mvF = 0; skips = 0; sawProt = false; return 'continue';
    }
    stopR = roam.hops >= MAX_HOPS ? 'resource_not_found_after_roam' : (sawProt ? 'player_building_protected' : defR); return 'break';
  };
  const rejTree = (tr) => {
    if (tr?.rejectedReason === 'player_building_protected') { sawProt = true; if (arr(tr?.logs)) for (const l of tr.logs) addP(l); }
    else if (tr?.rejectedReason === 'world_unloaded' && arr(tr?.logs)) for (const l of tr.logs) addF(l, 'world_unloaded');
  };
  const runTree = async (tr, mMap) => {
    if (arr(tr?.logs) && tr.logs.length > 0 && tr.logs.every((l) => { const k = posK(l); return !k || pEx.has(k) || fEx.has(k); })) return 'none';
    const r = await harvestTree(api, tr, { rD, tC, finT, aD, aT, mS, pEx, fEx, st }); if (r.ab) return 'aborted';
    if (arr(r.fails)) for (const f of r.fails) addF(f.pos, f.reason);
    if (r.got > 0) {
      dryPolls = 0; roam.hops = 0; fails = 0; mvF = 0; st.sawMY = false; sawProt = false;
      if (r.sr === 'inventory_low') { stopR = 'inventory_low'; return 'break'; }
      if (!api.aborted && (tC === 0 || st.g < tC)) await api.sleep(pollMs);
      return 'continue';
    }
    if (r.sr === 'player_mining_yield') { st.sawMY = true; if (mMap && arr(tr.logs)) for (const l of tr.logs) { const k = posK(l); if (k) mMap.set(k, normP(l)); } }
    else if (arr(tr.logs)) for (const l of tr.logs) addF(l, r.sr ?? 'unreachable');
    return 'none';
  };
  const findOpts = (ex) => ({ ...(bN ? { blockName: bN } : {}), ...(bNs.length > 0 ? { blockNames: bNs } : {}), maxDistance: maxD, minDy: -3, maxDy: wantsLog ? 8 : 5, excludeFooting: true, naturalResourceOnly: natOnly, ...(ex.length > 0 ? { excludePositions: ex } : {}) });

  while (tC === 0 || st.g < tC) {
    if (api.aborted) return ab();
    const v = await getV(api); if (api.aborted) return ab();
    if (v?.isSleeping === true) { await api.sleep(Math.max(400, pollMs)); continue; }
    const cb = aC ? await checkCombat(api) : 'ok'; if (cb === 'aborted') return ab(); if (cb === 'combat_noop') dryPolls = 0; if (cb === 'interjected') { dryPolls = 0; continue; }
    let inv = null;
    if (fn(S, 'inventory')) { inv = await S.inventory(); if (api.aborted) return ab(); if (inv?.readable && inv.emptySlots < mS) { stopR = 'inventory_low'; break; } }
    if (aT && !api.aborted) { const up = await upgradeTool(api); if (up.crafted && up.itemName) st.t.push(up.itemName); if (api.aborted) return ab(); }
    const sig = toolSig(inv, v, st.t); if (lastSig !== '' && sig !== lastSig && fEx.size > 0) { fEx.clear(); fails = 0; } lastSig = sig;
    const sp = v?.position ?? null; if (sp) seenSec.add(secK(sp));
    const sc = await getSocial(api, Math.max(24, maxD)); if (api.aborted) return ab();
    const mMap = new Map(mEx);
    for (const m of (arr(sc?.activePlayerMiningBlocks) ? sc.activePlayerMiningBlocks : [])) { const k = posK(m); if (k && !mMap.has(k)) mMap.set(k, normP(m)); }
    const hasScan = fn(S, 'scanNaturalTree'); let tAct = 'none';
    if (expLog && hasScan) {
      const tr = await S.scanNaturalTree(scanArgs(mMap)); if (api.aborted) return ab();
      if (tr?.found && tr.isNatural && (bNs.length === 0 || anyW || bNs.includes(tr.logName))) tAct = await runTree(tr, mMap); else if (tr && !tr.isNatural) rejTree(tr);
    }
    if (tAct === 'aborted') return ab(); if (tAct === 'continue') continue; if (tAct === 'break') break;
    const foot = footAt(sp), tgt = await S.findBlock(findOpts(mergeExcl(pEx, fEx, foot, mMap))); if (api.aborted) return ab();
    let exR = null;
    if (!tgt?.found || !tgt.position) {
      skips = 0;
      if (!st.sawMY && mMap.size > 0) { const pr = await S.findBlock(findOpts(mergeExcl(pEx, fEx, foot, null))); if (api.aborted) return ab(); if (pr?.found && pr.position && isPlayerMine(sc, pr.position)) st.sawMY = true; }
      if (!st.sawMY && wantsLog && !expLog && hasScan) {
        const fb = await S.scanNaturalTree(scanArgs(mMap)); if (api.aborted) return ab();
        if (fb?.found && fb.isNatural) tAct = await runTree(fb, mMap); else if (fb && !fb.isNatural) rejTree(fb);
        if (tAct === 'aborted') return ab(); if (tAct === 'continue') continue; if (tAct === 'break') break;
      }
      exR = st.g > 0 ? 'no_more_targets' : 'no_target_block';
    } else {
      const tk = posK(tgt.position);
      if (isPlayerMine(sc, tgt.position)) { st.sawMY = true; if (tk) mEx.set(tk, normP(tgt.position)); if (++skips < 6) continue; skips = 0; exR = 'player_mining_yield'; }
      else { const bad = (natOnly && isIce(tgt.name)) || (sp && isFoot(sp, tgt.position)), seen = Boolean(tk && (pEx.has(tk) || fEx.has(tk))); if (bad || seen) { if (bad) addP(tgt.position); if (++skips < (seen ? 4 : 12)) continue; skips = 0; exR = st.g > 0 ? 'no_more_targets' : 'no_target_block'; } }
      if (!exR) {
        skips = 0;
        if (hasScan && isLog(tgt.name)) {
          const tr = await S.scanNaturalTree({ position: tgt.position, maxDy: 14 }); if (api.aborted) return ab();
          if (tr?.found && tr.isNatural) { tAct = await runTree(tr, mMap); if (tAct === 'aborted') return ab(); if (tAct === 'continue') continue; if (tAct === 'break') break; if (tk && !fEx.has(tk)) addF(tgt.position, 'tree_skip'); continue; }
          if (tr?.rejectedReason === 'world_unloaded') { rejTree(tr); addF(tgt.position, 'world_unloaded'); continue; }
          if (tr?.rejectedReason === 'player_building_protected' || natOnly) { rejTree(tr); addP(tgt.position); continue; }
        }
        const mv = await moveTo(api, tgt.position, rD, 12000); if (api.aborted) return ab();
        if (!ok(mv)) {
          if (mv?.reason === 'recovering') { await api.sleep(Math.max(pollMs, 300)); continue; }
          addF(tgt.position, mv?.reason ?? 'unreachable'); fails += 1; mvF += 1; const now = Date.now();
          if (mvF >= 2 && !(v?.inWater === true && v?.onGround !== true) && fn(A, 'escapePit') && now - lastEsc >= 15_000) { lastEsc = now; const er = await A.escapePit({ maxPillars: 3, allowHarvest: true }); if (String(er?.reason ?? '') === 'in_water_not_pit' || String(er?.action ?? er?.output?.action ?? '') === 'in_water_not_pit') mvF = 0; }
          if (fails >= 5) exR = mv?.reason ?? 'unreachable'; else { await api.sleep(pollMs); continue; }
        } else {
          mvF = 0; const dr = await A.dig({ position: tgt.position, blockName: tgt.name, autoEquipTool: true }); if (api.aborted) return ab();
          if (ok(dr)) { st.g += 1; fails = 0; dryPolls = 0; roam.hops = 0; st.sawMY = false; sawProt = false; await note(api, 'gather_block'); if (aD && fn(S, 'findEntity')) { await api.sleep(380); if (!api.aborted) st.p += await collectDrops(api, 3, 6); } }
          else {
            if (dr?.reason === 'recovering') { await api.sleep(Math.max(pollMs, 300)); continue; }
            const dR = dr?.reason ?? 'dig_failed'; if (PROT.has(dR) || FOOT.has(dR)) addP(tgt.position); else addF(tgt.position, dR); fails += 1;
            if (dR === 'insufficient_tool_tier' && aT) { const up = await upgradeTool(api); if (up.crafted && up.itemName) { st.t.push(up.itemName); if (tk) fEx.delete(tk); fails = 0; continue; } }
            if (fails >= 5) exR = dR;
          }
        }
      }
    }
    if (exR) { const act = await exhaust(sp, exR); if (act === 'aborted') return ab(); if (act === 'continue') continue; break; }
    if (!api.aborted && (tC === 0 || st.g < tC)) await api.sleep(pollMs);
  }
  if (!api.aborted && wantsLog && fn(A, 'reclaimScaffolds')) {
    try {
      const vEnd = await getV(api);
      if (!api.aborted && (vEnd?.pendingTreeScaffolds ?? 0) > 0) {
        const rLeft = await A.reclaimScaffolds({ positions: [], includeActive: true, onlyOrigin: 'tree', maxDistance: 14 });
        if (!api.aborted && arr(rLeft?.remainingPositions) && rLeft.remainingPositions.length > 0) {
          let topL = rLeft.remainingPositions[0], minLY = topL.y;
          for (const q of rLeft.remainingPositions) { if (q.y > topL.y) topL = q; if (q.y < minLY) minLY = q.y; }
          await stepAside(api, topL, minLY);
          if (!api.aborted) {
            await A.reclaimScaffolds({ positions: rLeft.remainingPositions, includeActive: true, onlyOrigin: 'tree', maxDistance: 14 });
          }
        }
      }
    } catch {}
  }
  return { ok: st.g > 0, outcome: st.g > 0 ? 'success' : 'failure', reason: stopR, gathered: st.g, pickedDrops: st.p, craftedTools: st.t };
}
