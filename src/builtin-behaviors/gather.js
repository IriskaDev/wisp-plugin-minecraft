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

async function moveTo(api, pos, distance, timeoutMs, optional = false, exactY = false) {
  const v = await getV(api);
  if (v?.position && d3(v.position, pos) <= distance + 0.5 && (!exactY || Math.abs(v.position.y - pos.y) <= 0.35)) return { ok: true, outcome: 'success' };
  let r;
  try { r = await api.actions.moveNear({ position: pos, distance, timeoutMs, ...(optional ? { optional: true } : {}) }); }
  finally { if (!api.aborted) try { await api.actions.stopMove(); } catch {} }
  return r ?? { ok: false, outcome: 'failure', reason: 'move_failed' };
}

async function stepAside(api, pos, yPos) {
  if (fn(api.sense, 'findSafeSpot')) {
    const sp = await api.sense.findSafeSpot({ around: pos, minRadius: 1.2, maxRadius: 3.5, avoidSelfRadius: 0.4, maxYDelta: 4, requireAirFeet: true });
    if (api.aborted) return false;
    if (sp?.found && sp.position && ok(await moveTo(api, sp.position, 0.8, 5000, true))) return true;
  }
  const sy = fin(yPos) ? fl(yPos) : pos.y;
  for (const [dx, dz] of CARD) { if (api.aborted) return false; if (ok(await moveTo(api, { x: pos.x + dx + 0.5, y: sy, z: pos.z + dz + 0.5 }, 0.8, 4000, true))) return true; }
  return false;
}

const normDrop = (p) => { const f = p.y - fl(p.y); return { x: p.x, y: f > 0.01 && f < 0.9 ? fl(p.y) : p.y, z: p.z }; };

async function collectDrops(api, maxItems, maxDist = 7) {
  const S = api.sense;
  if (!fn(S, 'findEntity')) return 0;
  let picked = 0;
  const seenK = new Set(), seenH = new Set(), skip = (e, k, sc) => (e.handle && seenH.has(e.handle)) || (k && seenK.has(k)) || inDeathZ(sc, e.position);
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
    if (drop.handle) seenH.add(drop.handle);
    if (!ok(await moveTo(api, normDrop(drop.position), 0.8, 5000, true))) { if (api.aborted) break; if (dK) seenK.add(dK); continue; }
    if (api.aborted) break;
    if (!drop.handle && dK) seenK.add(dK);
    await api.sleep(160); picked += 1;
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

  const doDig = (l) => A.dig({ position: l, blockName: l.name ?? tree.logName, autoEquipTool: true });
  const undug = (y0 = -Infinity, y1 = Infinity) => logs.filter((l) => { const k = posK(l); return k && !dug.has(k) && !pEx.has(k) && l.y >= y0 && l.y <= y1; });
  const digLog = async (l, x = {}) => {
    if (api.aborted) return 'aborted';
    if (!finT && tC > 0 && st.g >= tC) { sr = 'completed'; return 'stop'; }
    const now = Date.now();
    if (now - cbAt >= 450) { cbAt = now; if ((await checkCombat(api)) === 'aborted') return 'aborted'; }
    if (got > 0 && got % 4 === 0 && fn(S, 'inventory')) {
      const inv = await S.inventory(); if (api.aborted) return 'aborted';
      if (inv?.readable && inv.emptySlots < mS) { sr = 'inventory_low'; return 'stop'; }
    }
    if (Date.now() - scAt >= 350) { sc = await getSocial(api, 16); scAt = Date.now(); if (api.aborted) return 'aborted'; }
    if (isPlayerMine(sc, l)) { st.sawMY = true; return 'yield'; }

    let sp = (await getV(api))?.position ?? null; if (api.aborted) return 'aborted';
    if (sp && isFoot(sp, l)) return 'footing';
    if ((sp ? eyeD(sp, l) : Infinity) > (x.maxR ?? 4.3)) {
      if (x.onP) return 'out_of_reach';
      const mv = await moveTo(api, l, x.mD ?? rD, 10000); if (api.aborted) return 'aborted';
      if (!ok(mv)) return mv?.reason === 'recovering' ? 'recovering' : 'unreachable';
      sp = (await getV(api))?.position ?? null; if (api.aborted) return 'aborted';
      if (sp && isFoot(sp, l)) return 'footing';
    }

    let dr = await doDig(l); if (api.aborted) return 'aborted';
    if (dr?.reason === 'recovering') { await api.sleep(300); if (api.aborted) return 'aborted'; dr = await doDig(l); if (api.aborted) return 'aborted'; }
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
    const maxY = Math.max(...rem.map((l) => l.y));
    let v = await getV(api); if (api.aborted) return;
    const cands = [];
    if (useSt && anch && !dug.has(posK(anch))) cands.push({ ...topP(anch), exactY: true });
    const base = anch ?? rem[0], gY = v?.position ? fl(v.position.y) : base.y;
    for (const [dx, dz] of CARD) cands.push({ x: base.x + dx + 0.5, y: gY, z: base.z + dz + 0.5, exactY: false });
    for (const spot of cands) {
      if (api.aborted) break;
      if (!ok(await moveTo(api, spot, 0.7, 7000, true, spot.exactY))) continue;
      if (api.aborted) return;
      v = await getV(api); if (api.aborted) return;
      const curY = v?.position ? fl(v.position.y) : spot.y;
      const pr = await A.pillarScaffold({ count: Math.max(1, Math.min(3, Math.ceil(maxY - (curY + 4)))), maxHeightDelta: 3, allowCheapFromInventory: true });
      if (arr(pr?.placedPositions) && pr.placedPositions.length > 0) { didSc = true; scaff.push(...pr.placedPositions); }
      if (api.aborted) return;
      if (pr?.ok || (pr?.heightGained ?? 0) > 0 || pr?.reason !== 'ceiling_blocked') break;
    }
    if (!api.aborted) await digAll(rem.filter((l) => !dug.has(posK(l))).sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z), { onP: true, maxR: 5.1 });
  };

  try {
    const baseY = tree.minY, topY = tree.maxY, strat = tree.strategy || 'ground';
    const anch = (arr(tree.basePositions) && tree.basePositions[0]) || logs[0];
    const iv = await getV(api); if (api.aborted) return ab();
    const selfY = iv?.position ? fl(iv.position.y) : baseY;

    if (strat === 'ground' || (strat === 'leave_bottom_1' && tree.partiallyFelled && baseY > selfY)) {
      const hi = tree.partiallyFelled && (tree.maxYRelativeToSelf ?? (topY - selfY)) >= 5;
      if (!(await digAll(hi ? undug(-Infinity, selfY + 4) : undug(), { mD: Math.max(2.0, rD) }))) return ab();
      const rem = undug(); if (rem.length > 0 && !sr) await pillarCut(rem, anch, false);
    } else if (strat === 'leave_bottom_1') {
      const stumps = undug(baseY, baseY);
      if (!(await digAll(undug(baseY + 1, baseY + 4)))) return ab();
      const top = undug(baseY + 5, Infinity).sort((a, b) => a.y - b.y);
      if (top.length > 0 && !sr && stumps.length > 0) {
        const s0 = stumps[0], sOk = await moveTo(api, topP(s0), 0.7, 7000, false, true);
        if (api.aborted) return ab();
        if (ok(sOk) && !(await digAll(top, { onP: true, maxR: 5.1 }))) return ab();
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
      const offScaff = async (list) => { if (!list.length) return; let top = list[0], minY = top.y; for (const q of list) { if (q.y > top.y) top = q; if (q.y < minY) minY = q.y; } await stepAside(api, top, minY); };
      try {
        await offScaff(scaff);
        const r1 = !api.aborted ? await A.reclaimScaffolds(scaff.length > 0 ? { positions: scaff } : {}) : null;
        if (!api.aborted && arr(r1?.remainingPositions) && r1.remainingPositions.length > 0) { await offScaff(r1.remainingPositions); if (!api.aborted) await A.reclaimScaffolds({ positions: r1.remainingPositions }); }
      } catch {}
    }
  }
  if (api.aborted) return ab();
  if (!sr) for (const s0 of undug(tree.minY, tree.minY)) { if (api.aborted || sr) break; let r = await digLog(s0); if (r === 'footing') { await stepAside(api, s0); if (api.aborted) return ab(); r = await digLog(s0); } if (r === 'aborted') return ab(); }
  if (!api.aborted && aD && got > 0) { await api.sleep(350); if (!api.aborted) st.p += await collectDrops(api, Math.min(16, Math.max(6, got)), 9); }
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
  const aD = P.autoCollectDrops !== false, aT = P.autoUpgradeTools !== false, finT = P.finishTree === true || tC === 0 || tC >= 6, aC = P.allowCombatAssist !== false;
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
  const scanArgs = () => ({ ...(reqSp ? { species: reqSp } : {}), maxDistance: Math.min(24, maxD), maxDy: 14 });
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
  const findOpts = (ex) => ({ ...(bN ? { blockName: bN } : {}), ...(bNs.length > 0 ? { blockNames: bNs } : {}), maxDistance: maxD, minDy: -3, maxDy: 5, excludeFooting: true, naturalResourceOnly: natOnly, ...(ex.length > 0 ? { excludePositions: ex } : {}) });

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
      const tr = await S.scanNaturalTree(scanArgs()); if (api.aborted) return ab();
      if (tr?.found && tr.isNatural && (bNs.length === 0 || anyW || bNs.includes(tr.logName))) tAct = await runTree(tr, mMap); else if (tr && !tr.isNatural) rejTree(tr);
    }
    if (tAct === 'aborted') return ab(); if (tAct === 'continue') continue; if (tAct === 'break') break;
    const foot = footAt(sp), tgt = await S.findBlock(findOpts(mergeExcl(pEx, fEx, foot, mMap))); if (api.aborted) return ab();
    let exR = null;
    if (!tgt?.found || !tgt.position) {
      skips = 0;
      if (!st.sawMY && mMap.size > 0) { const pr = await S.findBlock(findOpts(mergeExcl(pEx, fEx, foot, null))); if (api.aborted) return ab(); if (pr?.found && pr.position && isPlayerMine(sc, pr.position)) st.sawMY = true; }
      if (!st.sawMY && wantsLog && !expLog && hasScan) {
        const fb = await S.scanNaturalTree(scanArgs()); if (api.aborted) return ab();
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
          if (ok(dr)) { st.g += 1; fails = 0; dryPolls = 0; roam.hops = 0; st.sawMY = false; sawProt = false; await note(api, 'gather_block'); if (aD) { await api.sleep(200); if (!api.aborted) st.p += await collectDrops(api, 1, 6); } }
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
  return { ok: st.g > 0, outcome: st.g > 0 ? 'success' : 'failure', reason: stopR, gathered: st.g, pickedDrops: st.p, craftedTools: st.t };
}
