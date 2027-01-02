export const meta = {
  name: 'dig_blocks',
  description:
    '精准挖掘指定坐标/小区域/方向矿道（"stairs_down" 45°斜下、"stairs_up"/"stairs" 45°斜上、"tunnel" 水平1×2矿道，须传 direction；"straight_down"/"straight_up" 垂直直挖为高危操作，须顶层传 ignoreDanger:true 放行）或近距可见目标方块，自动跳过空气格，可选拾掉落。',
  params: {
    positions: {
      type: 'array',
      description: '显式坐标列表 [{ x, y, z }, ...]，最多 48 块',
    },
    pattern: {
      type: 'string',
      description:
        '特殊挖掘模式："stairs_down"（45°斜下矿道，清3格净空）、"stairs_up"/"stairs"（45°斜上台阶）、"tunnel"（水平1×2平推矿道）、"straight_down"（1×1脚底直挖，高危需 ignoreDanger:true）、"straight_up"（1×1头顶直挖，高危需 ignoreDanger:true）',
    },
    direction: {
      type: 'string',
      description: 'pattern="stairs_down" / "stairs_up" / "stairs" / "tunnel" 时的必填掘进方向（north/south/east/west/ne/nw/se/sw 等；straight_down/straight_up 无需）',
    },
    steps: {
      type: 'number',
      description: '掘进级数/深度：stairs_down / tunnel / straight_down 为 1–16（默认 6）；stairs_up 1–10 / straight_up 1–12（默认 4）',
    },
    placeTorches: {
      type: 'boolean',
      default: true,
      description: 'pattern="stairs_down" 或 "tunnel" 时是否每隔 6 格顺手插火把照明（背包无火把时静默跳过）',
    },
    pillarUp: {
      type: 'boolean',
      default: true,
      description: 'pattern="straight_up" 时是否每挖一格顺手垫脚手架上升（无垫脚材料时仍可继续挖触及范围内的头顶格）',
    },
    from: {
      type: 'object',
      description: '与 to 配合指定小长方体清理范围起点 { x, y, z }',
    },
    to: {
      type: 'object',
      description: '与 from 配合指定小长方体清理范围终点 { x, y, z }',
    },
    blockName: {
      type: 'string',
      default: '',
      description: '目标方块名（如 oak_log / stone / dirt，兼容 tree / log / cobble 等常用词）',
    },
    count: {
      type: 'number',
      default: 4,
      description: '按 blockName 检索时的期望挖掘数量（1–32，默认 4）',
    },
    maxDistance: {
      type: 'number',
      default: 24,
      description: '按 blockName 检索时的最大水平距离（格，2–40，默认 24）',
    },
    collectDrops: {
      type: 'boolean',
      default: true,
      description: '挖掘完成后是否顺手拾取附近地面掉落物',
    },
    followVein: {
      type: 'boolean',
      default: true,
      description: '显式挖到矿石后是否自动顺着 26 邻域暴露同种矿脉连挖（默认 true）',
    },
    maxVeinBlocks: {
      type: 'number',
      default: 16,
      description: '单次矿脉连挖最大扩展格数（1–32，默认 16）',
    },
    stopOnOre: {
      type: 'boolean',
      default: true,
      description: 'stairs_down / tunnel / straight_down / straight_up 掘进途中发现新暴露矿脉时是否立即停步并汇报（默认 true）',
    },
    stopOnCopper: {
      type: 'boolean',
      default: false,
      description: '掘进遇矿停步（stopOnOre）时是否也将铜矿作为停步目标（默认 false，默认仅在暴露铁/煤/金/钻/红石/青金石/绿宝石等矿脉时停步）',
    },
  },
};

const LOG_ALIASES = { 金合欢原木: 'acacia_log', 金合欢: 'acacia_log', 金合欢木: 'acacia_log', 橡木原木: 'oak_log', 橡树原木: 'oak_log', 橡木: 'oak_log', 白桦原木: 'birch_log', 桦木原木: 'birch_log', 白桦: 'birch_log', 云杉原木: 'spruce_log', 松木原木: 'spruce_log', 云杉: 'spruce_log', 丛林原木: 'jungle_log', 深色橡木原木: 'dark_oak_log', 红树原木: 'mangrove_log', 樱花原木: 'cherry_log', 苍白橡木原木: 'pale_oak_log' };
const LOGS = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log', 'pale_oak_log'];
const SOLID_STONES = ['stone', 'cobblestone', 'cobbled_deepslate'];
const STONES = ['stone', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite'];
const ORE_FAMILIES = [
  ['iron_ore', 'deepslate_iron_ore'],
  ['coal_ore', 'deepslate_coal_ore'],
  ['copper_ore', 'deepslate_copper_ore'],
  ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  ['diamond_ore', 'deepslate_diamond_ore'],
  ['redstone_ore', 'deepslate_redstone_ore'],
  ['lapis_ore', 'deepslate_lapis_ore'],
  ['emerald_ore', 'deepslate_emerald_ore'],
  ['nether_quartz_ore'],
  ['ancient_debris'],
];
const VALUABLE_STAIRS_ORES = ORE_FAMILIES.flat();
const DEFAULT_STOP_ORES = ORE_FAMILIES.filter((fam) => !fam.includes('copper_ore')).flat();
const cleanBlockName = (v) => String(v ?? '').trim().toLowerCase().replace(/^minecraft:/, '');
const oreFamilyOf = (raw) => {
  const n = cleanBlockName(raw);
  return ORE_FAMILIES.find((fam) => fam.includes(n)) ?? null;
};
const STAIR_STEP_FILLERS = [
  'cobbled_deepslate',
  'cobblestone',
  'dirt',
  'tuff',
  'stone',
  'andesite',
  'diorite',
  'granite',
  'netherrack',
  'sandstone',
  'oak_planks',
  'birch_planks',
  'spruce_planks',
];
const WALKABLE_TORCH_NAMES = new Set(['torch', 'wall_torch', 'soul_torch', 'soul_wall_torch']);
const isPassableStepSupport = (rawName) => {
  const n = cleanBlockName(rawName);
  return (
    n === '' ||
    n === 'air' ||
    n === 'cave_air' ||
    n === 'void_air' ||
    n === 'water' ||
    n === 'flowing_water' ||
    n === 'short_grass' ||
    n === 'tall_grass' ||
    n === 'grass' ||
    n === 'fern' ||
    n === 'snow' ||
    n === 'torch' ||
    n === 'wall_torch' ||
    n === 'soul_torch' ||
    n === 'soul_wall_torch'
  );
};
const pickStairStepFiller = async (sense) => {
  if (!fn(sense, 'inventory')) return 'cobblestone';
  try {
    const inv = await sense.inventory();
    const counts = new Map();
    for (const it of arr(inv?.items) ? inv.items : []) {
      const n = cleanBlockName(it?.name);
      if (n !== '' && typeof it?.count === 'number' && it.count > 0) {
        counts.set(n, (counts.get(n) ?? 0) + it.count);
      }
    }
    for (const cand of STAIR_STEP_FILLERS) {
      if ((counts.get(cand) ?? 0) > 0) return cand;
    }
  } catch {
    /* ignore */
  }
  return null;
};

const fl = Math.floor, fin = Number.isFinite, arr = Array.isArray, fn = (o, k) => typeof o?.[k] === 'function';
const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const pKey = (p) => `${fl(p.x)},${fl(p.y)},${fl(p.z)}`;
const floorPos = (p) => ({ x: fl(p.x), y: fl(p.y), z: fl(p.z) });
const isAirDig = (r) => /目标是空气|target_is_air|already_air|air_block|^air$|cave_air|void_air/i.test(String(r ?? '').trim());
const isLogName = (n) => LOGS.includes(n) || n.endsWith('_log') || n.endsWith('_stem') || n.endsWith('_wood') || n.endsWith('_hyphae') || n === 'bamboo_block' || n === 'stripped_bamboo_block';
const readV = async (api) => (fn(api.sense, 'vitals') ? await api.sense.vitals() : null);
const isRetry = (r) => r?.reason === 'no_path' || r?.reason === 'path_timeout' || r?.reason === 'timeout' || r?.outcome === 'timeout';
const d3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const eyeDist = (v, p) => v?.position ? Math.hypot(v.position.x - (p.x + 0.5), v.position.y + 1.62 - (p.y + 0.5), v.position.z - (p.z + 0.5)) : Infinity;
const normDrop = (p) => { const f = p.y - fl(p.y); return { x: p.x, y: f > 0.01 && f < 0.9 ? fl(p.y) : p.y, z: p.z }; };

function inDeathZ(sc, pos) {
  if (!pos || !arr(sc?.deathDropExclusionZones)) return false;
  const now = typeof sc?.nowMs === 'number' && fin(sc.nowMs) ? sc.nowMs : Date.now();
  for (const z of sc.deathDropExclusionZones) {
    if (!z || typeof z.x !== 'number' || typeof z.y !== 'number' || typeof z.z !== 'number') continue;
    if (typeof z.expiresAtMs === 'number' && z.expiresAtMs <= now) continue;
    const r = typeof z.radius === 'number' && fin(z.radius) && z.radius > 0 ? z.radius : 6;
    if (d3(pos, z) <= r + 0.25) return true;
  }
  return false;
}

async function collectNearbyDrops(api, opts = {}) {
  const S = api.sense, A = api.actions;
  if (api.aborted || !fn(S, 'findEntity')) return 0;
  const wMs = typeof opts.waitMs === 'number' && opts.waitMs >= 0 ? opts.waitMs : 350;
  const maxD = Math.max(2, Math.min(16, Number(opts.maxDistance) || 9));
  const maxI = Math.min(16, Math.max(6, fl(Number(opts.expectedCount) || 6)));
  const allowOpenDoors = opts.allowOpenDoors !== false;
  const avoidWater = opts.avoidWater === true;
  if (wMs > 0) await api.sleep(wMs);
  let picked = 0;
  const failH = new Set(), triedH = new Set(), seenK = new Set();
  const skip = (e, k, sc) => (e.handle && (failH.has(e.handle) || triedH.has(e.handle))) || (!e.handle && k && seenK.has(k)) || inDeathZ(sc, e.position);
  const checkStillPresent = async (handle) => {
    if (!handle) return { still: false, entity: null };
    if (fn(S, 'observe')) {
      const post = await S.observe({ radius: maxD, includeBlocks: false }).catch(() => null);
      if (api.aborted) return { still: false, entity: null };
      const ent = arr(post?.entities) ? post.entities.find((e) => e?.handle === handle) : null;
      return { still: Boolean(ent), entity: ent || null };
    }
    if (fn(S, 'findEntity')) {
      const fe = await S.findEntity({ kind: 'item', maxDistance: maxD }).catch(() => null);
      if (api.aborted) return { still: false, entity: null };
      if (fe?.found && fe.handle === handle) return { still: true, entity: fe };
      return { still: false, entity: null };
    }
    return { still: false, entity: null };
  };
  for (let i = 0; i < maxI && !api.aborted; i += 1) {
    const sc = fn(S, 'socialContext') ? await S.socialContext({ maxDistance: Math.max(16, maxD) }).catch(() => null) : null;
    if (api.aborted) break;
    const sp = (await readV(api))?.position ?? null;
    if (api.aborted) break;
    let drop = null;
    const dr = await S.findEntity({ kind: 'item', maxDistance: maxD });
    if (api.aborted) break;
    const drOk = Boolean(dr?.found && dr.position && !skip(dr, pKey(dr.position), sc));
    if (drOk && (!sp || Math.abs(dr.position.y - sp.y) <= (avoidWater ? 1.5 : 2) || !fn(S, 'observe'))) {
      drop = dr;
    } else if (fn(S, 'observe')) {
      const obs = await S.observe({ radius: maxD, includeBlocks: false });
      if (api.aborted) break;
      const rp = obs?.vitals?.position ?? obs?.position ?? sp, list = [];
      for (const e of arr(obs?.entities) ? obs.entities : []) {
        if (!e || e.category !== 'item' || !e.position || skip(e, pKey(e.position), sc)) continue;
        const d = typeof e.distance === 'number' ? e.distance : (rp ? d3(rp, e.position) : 0);
        if (d > maxD) continue;
        const dy = rp ? Math.abs(e.position.y - rp.y) : 0;
        if (avoidWater && dy > 1.5) continue;
        list.push({ e, s: d + (dy > 2 ? 100 + dy * 4 : 0) });
      }
      list.sort((a, b) => a.s - b.s);
      drop = list.length > 0 ? list[0].e : (drOk && (!avoidWater || !sp || Math.abs(dr.position.y - sp.y) <= 1.5) ? dr : null);
    } else if (drOk) drop = dr;
    if (!drop?.position) break;
    const dk = pKey(drop.position);
    let mv = null;
    try {
      mv = await A.moveNear({
        position: normDrop(drop.position),
        distance: 0.5,
        verticalTolerance: 1.5,
        ...(allowOpenDoors ? {} : { allowOpenDoors: false }),
        ...(avoidWater ? { requireDryLand: true } : {}),
        timeoutMs: 3500,
      });
    } catch { mv = null; }
    finally { if (!api.aborted && fn(A, 'stopMove')) try { await A.stopMove(); } catch {} }
    if (api.aborted) break;
    if (!isOk(mv)) { if (drop.handle) failH.add(drop.handle); else if (dk) seenK.add(dk); continue; }
    await api.sleep(200);
    if (api.aborted) break;
    let check = await checkStillPresent(drop.handle);
    if (api.aborted) break;
    if (check.still) {
      try {
        await A.moveNear({
          position: normDrop(check.entity?.position ?? drop.position),
          distance: 0.35,
          verticalTolerance: 1.5,
          ...(allowOpenDoors ? {} : { allowOpenDoors: false }),
          ...(avoidWater ? { requireDryLand: true } : {}),
          timeoutMs: 2500,
        });
      } catch {}
      finally { if (!api.aborted && fn(A, 'stopMove')) try { await A.stopMove(); } catch {} }
      if (api.aborted) break;
      await api.sleep(260);
      if (api.aborted) break;
      check = await checkStillPresent(drop.handle);
      if (api.aborted) break;
    }
    if (check.still) { if (drop.handle) failH.add(drop.handle); else if (dk) seenK.add(dk); continue; }
    if (drop.handle) triedH.add(drop.handle); else if (dk) seenK.add(dk);
    picked += 1;
  }
  return picked;
}

async function scanRemainingDrops(api) {
  const S = api.sense;
  if (api.aborted || !fn(S, 'observe')) return {};
  try {
    const sc = fn(S, 'socialContext') ? await S.socialContext({ maxDistance: 16 }).catch(() => null) : null;
    if (api.aborted) return {};
    const obs = await S.observe({ radius: 10, includeBlocks: false });
    if (api.aborted) return {};
    const sp = obs?.vitals?.position ?? obs?.position ?? (await readV(api))?.position ?? null;
    const names = []; let cnt = 0;
    for (const e of arr(obs?.entities) ? obs.entities : []) {
      if (!e || e.category !== 'item' || !e.position) continue;
      const d = typeof e.distance === 'number' ? e.distance : (sp ? d3(sp, e.position) : 0);
      if (d > 10 || (sp && Math.abs(e.position.y - sp.y) > 2) || inDeathZ(sc, e.position)) continue;
      cnt += 1;
      const nm = (typeof e.itemName === 'string' && e.itemName.trim()) || (typeof e.displayName === 'string' && e.displayName.trim() && e.displayName.toLowerCase() !== 'item' ? e.displayName.trim() : '') || (typeof e.name === 'string' && e.name.trim() && e.name.toLowerCase() !== 'item' ? e.name.trim() : '');
      if (nm && !names.includes(nm) && names.length < 3) names.push(nm);
    }
    return { remainingDropsNearby: cnt, remainingDropNames: names };
  } catch { return {}; }
}

async function fellWholeScannedTree(api, tree, seen, excludePositions, st) {
  const uLogs = [], lSeen = new Set();
  for (const raw of tree.logs ?? []) { const lp = floorPos(raw), k = pKey(lp); if (!lSeen.has(k)) { lSeen.add(k); uLogs.push(lp); } if (!seen.has(k)) { seen.add(k); excludePositions.push(lp); } }
  for (const rb of tree.basePositions ?? []) { const bp = floorPos(rb), bk = pKey(bp); if (!seen.has(bk)) { seen.add(bk); excludePositions.push(bp); } }
  if (!uLogs.length) return 0;
  const bKeys = new Set((tree.basePositions ?? []).map(pKey)), minY = typeof tree.minY === 'number' ? tree.minY : Math.min(...uLogs.map((l) => l.y));
  const v0 = await readV(api), startY = v0?.position ? fl(v0.position.y) : minY;
  const gAnch = (tree.basePositions ?? [])[0] ?? { x: uLogs[0].x, y: startY, z: uLogs[0].z };
  const byAsc = (a, b) => a.y - b.y || a.x - b.x || a.z - b.z;
  const stumps = bKeys.size > 0 && uLogs.length > bKeys.size ? uLogs.filter((l) => bKeys.has(pKey(l))).sort(byAsc) : [];
  const mainOrd = stumps.length > 0
    ? [...uLogs.filter((l) => !bKeys.has(pKey(l)) && l.y <= minY + 4).sort(byAsc), ...uLogs.filter((l) => !bKeys.has(pKey(l)) && l.y > minY + 4).sort(byAsc)]
    : [...uLogs].sort(byAsc);
  const dugSet = new Set(), scaff = []; let didSc = false, treeDug = 0;

  const isLeafName = (n) => { const s = typeof n === 'string' ? n.trim().toLowerCase() : ''; return Boolean(s) && (s.endsWith('_leaves') || s === 'azalea' || s === 'flowering_azalea' || s === 'mangrove_roots' || s === 'vine' || s === 'moss_carpet'); };
  const isStandingOn = (sp, bp) => {
    if (!sp || !bp) return false;
    const hw = 0.3 - 1e-6;
    const x0 = fl(sp.x - hw), x1 = fl(sp.x + hw), z0 = fl(sp.z - hw), z1 = fl(sp.z + hw);
    const fy = fl(sp.y + 1e-5) - 1;
    const ys = sp.y - fl(sp.y) > 0.15 ? [fy, fl(sp.y)] : [fy];
    return ys.includes(bp.y) && bp.x >= x0 && bp.x <= x1 && bp.z >= z0 && bp.z <= z1;
  };
  const clearLeafAt = async (bp) => {
    if (api.aborted || !fn(api.sense, 'inspectBlock')) return false;
    try {
      const blk = await api.sense.inspectBlock({ position: bp });
      if (api.aborted || !blk?.found || !isLeafName(blk.name)) return false;
      const r = await api.actions.dig({ position: bp, blockName: blk.name, autoEquipTool: false });
      return isOk(r);
    } catch { return false; }
  };
  const stepOffBlock = async (bp, groundY) => {
    const isOff = (vp) => {
      if (!vp) return false;
      if (isStandingOn(vp, bp)) return false;
      if (scaff.some((q) => isStandingOn(vp, q))) return false;
      return true;
    };
    const vInit = await readV(api);
    if (vInit?.position && isOff(vInit.position)) return true;
    if (fn(api.sense, 'findSafeSpot')) {
      const sp = await api.sense.findSafeSpot({ around: bp, minRadius: 1.5, maxRadius: 4.0, avoidSelfRadius: 0.9, maxYDelta: 5, requireAirFeet: true });
      if (api.aborted) return false;
      if (sp?.found && sp.position) {
        await api.actions.moveNear({ position: sp.position, distance: 0.4, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 5000 });
        if (api.aborted) return false;
        const va = await readV(api);
        if (isOff(va?.position)) return true;
      }
    }
    const sy = fin(groundY) ? fl(groundY) : bp.y;
    const dirs = [[2, 0, 0.6], [0, 2, 0.6], [-2, 0, 0.6], [0, -2, 0.6], [1, 1, 0.3], [-1, 1, 0.3], [-1, -1, 0.3], [1, -1, 0.3], [1, 0, 0.15], [0, 1, 0.15], [-1, 0, 0.15], [0, -1, 0.15]];
    for (const [dx, dz, dist] of dirs) {
      if (api.aborted) return false;
      await api.actions.moveNear({ position: { x: bp.x + dx + 0.5, y: sy, z: bp.z + dz + 0.5 }, distance: dist, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 4000 });
      if (api.aborted) return false;
      const va = await readV(api);
      if (isOff(va?.position)) return true;
    }
    if (fn(api.sense, 'inspectBlock')) {
      const vLeaf = await readV(api);
      const curY = vLeaf?.position ? fl(vLeaf.position.y) : bp.y;
      for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
        if (api.aborted) return false;
        const c1 = await clearLeafAt({ x: bp.x + dx, y: curY + 1, z: bp.z + dz });
        const c2 = await clearLeafAt({ x: bp.x + dx, y: curY + 2, z: bp.z + dz });
        if (!c1 && !c2) continue;
        await api.actions.moveNear({ position: { x: bp.x + dx + 0.5, y: sy, z: bp.z + dz + 0.5 }, distance: 0.15, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 4000 });
        if (api.aborted) return false;
        const va = await readV(api);
        if (isOff(va?.position)) return true;
      }
    }
    return false;
  };

  const appH = async (tp, cp, hp = 20, tight = false) => {
    const cy = cp ? fl(cp.y) : minY;
    const base = { position: { x: tp.x + 0.5, y: tp.y > cy ? cy : tp.y, z: tp.z + 0.5 }, verticalTolerance: 2, allowParkour: true, bypassBlacklist: true, maxDropDown: hp >= 14 ? 4 : 3, timeoutMs: 8000 };
    let mv = await api.actions.moveNear({ ...base, distance: tight ? 1.2 : 1.8 });
    if (api.aborted) return 'aborted';
    if (!isOk(mv) && isRetry(mv)) { mv = await api.actions.moveNear({ ...base, distance: tight ? 1.6 : 2.2 }); if (api.aborted) return 'aborted'; }
    return isOk(mv) ? 'ok' : (mv?.reason || 'move_failed');
  };
  const digLog = async (tp, maxR) => {
    let vn = await readV(api); if (api.aborted) return 'aborted';
    if (vn?.position && isStandingOn(vn.position, tp)) {
      await stepOffBlock(tp, minY);
      if (api.aborted) return 'aborted';
      vn = (await readV(api)) || vn; if (api.aborted) return 'aborted';
    }
    const fY0 = vn?.position ? fl(vn.position.y) : minY;
    const hNow = vn?.position ? Math.hypot(vn.position.x - (tp.x + 0.5), vn.position.z - (tp.z + 0.5)) : Infinity;
    const highLog = tp.y - fY0 >= 3;
    const eD0 = eyeDist(vn, tp);
    if (eD0 > maxR || (!didSc && highLog && hNow > 1.8 && eD0 > 3.8)) {
      const hr = await appH(tp, vn?.position ?? null, typeof vn?.health === 'number' && fin(vn.health) ? vn.health : 20, highLog);
      if (hr === 'aborted') return 'aborted';
      vn = (await readV(api)) || vn; if (api.aborted) return 'aborted';
      if (hr !== 'ok' && eyeDist(vn, tp) > 4.6) { st.lastReason = hr; st.lastDetail = ''; st.failedPositions.push({ ...tp, reason: hr }); return 'failed'; }
    }
    const fY = vn?.position ? fl(vn.position.y) : minY, eD = eyeDist(vn, tp);
    let pAnc = false;
    if (eD > maxR) {
      if (tp.y - fY > 4) {
        const stmp = uLogs.find((l) => bKeys.has(pKey(l)) && !dugSet.has(pKey(l)));
        if (stmp && vn?.position && fl(vn.position.y) <= stmp.y) {
          await clearLeafAt({ x: fl(vn.position.x), y: fl(vn.position.y) + 2, z: fl(vn.position.z) });
          await clearLeafAt({ x: stmp.x, y: stmp.y + 2, z: stmp.z });
          await clearLeafAt({ x: stmp.x, y: stmp.y + 3, z: stmp.z });
          if (api.aborted) return 'aborted';
          await api.actions.moveNear({ position: { x: stmp.x + 0.5, y: stmp.y + 1, z: stmp.z + 0.5 }, distance: 0.55, verticalTolerance: 1.5, exactY: true, timeoutMs: 6000 });
          if (api.aborted) return 'aborted'; vn = (await readV(api)) || vn;
        }
        const cfY = vn?.position ? fl(vn.position.y) : fY;
        if (tp.y - cfY > 4 && fn(api.actions, 'pillarScaffold')) {
          const wantScaff = Math.max(1, Math.min(3, Math.ceil(tp.y - (cfY + 4))));
          const pr = await api.actions.pillarScaffold({ count: wantScaff, maxHeightDelta: 3, allowCheapFromInventory: true, clearLeaves: true });
          if (arr(pr?.placedPositions) && pr.placedPositions.length > 0) { didSc = true; pAnc = true; scaff.push(...pr.placedPositions); }
          if (api.aborted) return 'aborted';
          if ((!arr(pr?.placedPositions) || pr.placedPositions.length === 0) && (pr?.reason === 'ceiling_blocked' || !pr?.ok)) {
            const cands = [];
            const seenC = new Set();
            const curBaseY = vn?.position ? fl(vn.position.y) : minY;
            for (const anchor of [tp, gAnch]) {
              for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
                const cx = anchor.x + dx, cz = anchor.z + dz;
                const ck = `${cx},${curBaseY},${cz}`;
                if (seenC.has(ck)) continue;
                seenC.add(ck);
                cands.push({ x: cx + 0.5, y: curBaseY, z: cz + 0.5 });
              }
            }
            for (const spot of cands) {
              if (api.aborted) return 'aborted';
              await clearLeafAt({ x: fl(spot.x), y: curBaseY + 2, z: fl(spot.z) });
              const mvSpot = await api.actions.moveNear({ position: spot, distance: 0.7, verticalTolerance: 2, timeoutMs: 6000 });
              if (api.aborted) return 'aborted';
              if (!isOk(mvSpot)) continue;
              const va = (await readV(api)) || vn;
              const ny = va?.position ? fl(va.position.y) : curBaseY;
              if (tp.y - ny <= 4) { pAnc = true; break; }
              const pr2 = await api.actions.pillarScaffold({ count: Math.max(1, Math.min(3, Math.ceil(tp.y - (ny + 4)))), maxHeightDelta: 3, allowCheapFromInventory: true, clearLeaves: true });
              if (arr(pr2?.placedPositions) && pr2.placedPositions.length > 0) { didSc = true; pAnc = true; scaff.push(...pr2.placedPositions); }
              if (api.aborted) return 'aborted';
              if (pr2?.ok || (pr2?.heightGained ?? 0) > 0) break;
            }
          }
        }
      }
      if (!pAnc) {
        const vp = (await readV(api)) || vn;
        if (eyeDist(vp, tp) > maxR) {
          const hr = await appH(tp, vp?.position ?? null, 20, true);
          if (hr === 'aborted') return 'aborted';
          const vpAfter = (await readV(api)) || vp;
          if (hr !== 'ok' && eyeDist(vpAfter, tp) > 4.6) { st.lastReason = hr; st.lastDetail = ''; st.failedPositions.push({ ...tp, reason: hr }); return 'failed'; }
        }
      }
    }
    let dr = await api.actions.dig({ position: tp, autoEquipTool: true, clearOccludingLeaves: true });
    if (api.aborted) return 'aborted';
    if (!isOk(dr) && (dr?.reason === 'footing_protected' || dr?.reason === 'footing_support')) {
      await stepOffBlock(tp, minY);
      if (api.aborted) return 'aborted';
      dr = await api.actions.dig({ position: tp, autoEquipTool: true, clearOccludingLeaves: true });
      if (api.aborted) return 'aborted';
    }
    if (!isOk(dr) && !pAnc && (dr?.reason === 'line_of_sight_blocked' || dr?.reason === 'out_of_reach' || String(dr?.reason ?? '').includes('太远'))) {
      await clearLeafAt({ x: tp.x, y: tp.y - 1, z: tp.z });
      const vp2 = (await readV(api)) || vn;
      if (vp2?.position) await appH(tp, vp2.position, 20, true);
      if (api.aborted) return 'aborted';
      dr = await api.actions.dig({ position: tp, autoEquipTool: true, clearOccludingLeaves: true });
      if (api.aborted) return 'aborted';
    }
    if (isOk(dr)) { dugSet.add(pKey(tp)); treeDug += 1; st.dugCount += 1; return 'ok'; }
    st.lastReason = dr?.reason || 'dig_failed'; st.lastDetail = typeof dr?.detail === 'string' ? dr.detail : ''; st.failedPositions.push({ ...tp, reason: st.lastReason }); return 'failed';
  };

  try { for (const lp of mainOrd) if (api.aborted || (await digLog(lp, 4.5)) === 'aborted') break; }
  finally {
    if (!api.aborted && (didSc || scaff.length > 0) && fn(api.actions, 'reclaimScaffolds')) {
      try {
        let remRes = await api.actions.reclaimScaffolds(
          scaff.length > 0
            ? { positions: scaff, includeActive: true, onlyOrigin: 'tree', maxDistance: 14 }
            : { includeActive: true, onlyOrigin: 'tree', maxDistance: 14 },
        );
        let rem = arr(remRes?.remainingPositions) ? remRes.remainingPositions : [];
        for (let round = 0; round < 3 && !api.aborted && rem.length > 0; round += 1) {
          let topR = rem[0];
          for (const q of rem) if (q.y > topR.y) topR = q;
          const va = await readV(api);
          if (api.aborted) break;
          const onRem = Boolean(va?.position && rem.some((p) => isStandingOn(va.position, p)));
          if (onRem) {
            await stepOffBlock(topR, minY);
          } else if (va?.position && eyeDist(va, topR) > 4.5) {
            await api.actions.moveNear({
              position: { x: topR.x + 0.5, y: Math.min(minY, topR.y), z: topR.z + 0.5 },
              distance: 3.0,
              verticalTolerance: 3,
              maxDropDown: 5,
              timeoutMs: 5000,
            });
          } else if (round > 0) {
            break;
          }
          if (api.aborted) break;
          remRes = await api.actions.reclaimScaffolds({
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
    }
    if (!api.aborted && didSc && fn(api.actions, 'moveNear')) {
      try {
        const ve = await readV(api);
        if (ve?.position && fl(ve.position.y) >= startY + 3) {
          const hp = typeof ve.health === 'number' && fin(ve.health) ? ve.health : 20;
          await api.actions.moveNear({ position: { x: gAnch.x + 0.5, y: startY, z: gAnch.z + 0.5 }, distance: 2.5, verticalTolerance: 2, allowDig: true, maxDropDown: hp >= 16 ? 7 : hp >= 12 ? 5 : 3, bypassBlacklist: true, timeoutMs: 8000 });
        }
      } catch {}
    }
  }
  if (!api.aborted && stumps.length > 0) {
    for (const sp of stumps) {
      if (api.aborted || (await digLog(sp, 4.5)) === 'aborted') break;
    }
  }
  if (st.collectDrops && treeDug > 0 && !api.aborted) {
    const treeH = (typeof tree.maxY === 'number' ? tree.maxY : Math.max(...uLogs.map((l) => l.y))) - minY;
    st.dropsPicked = (st.dropsPicked || 0) + await collectNearbyDrops(api, { waitMs: treeH >= 5 ? 550 : 480, maxDistance: 10, expectedCount: treeDug + 2 });
    if (treeH >= 5 && !api.aborted) {
      st.dropsPicked = (st.dropsPicked || 0) + await collectNearbyDrops(api, { waitMs: 350, maxDistance: 10, expectedCount: 6 });
    }
  }
  return treeDug;
}

function resolveCands(rawName) {
  const s = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
  if (!s) return [];
  if (['tree', 'trees', 'wood', 'woods', 'log', 'logs', 'nearby_log', 'nearest_log', '原木', '木头', '木材', '树', '树木', '树干', '树林', '附近的树', '附近原木'].includes(s)) return LOGS;
  if (LOG_ALIASES[s]) return [LOG_ALIASES[s]];
  if (['cobble', 'cobblestone', 'stone', '圆石'].includes(s)) return SOLID_STONES;
  if (['rock', 'rocks', '石头', '岩石'].includes(s)) return STONES;
  return [s.startsWith('minecraft:') ? s.slice(10) : s];
}

function expandBox(from, to, sp) {
  const f = floorPos(from), t = floorPos(to), out = [], cols = [];
  const x0 = Math.min(f.x, t.x), x1 = Math.max(f.x, t.x), y0 = Math.min(f.y, t.y), y1 = Math.max(f.y, t.y), z0 = Math.min(f.z, t.z), z1 = Math.max(f.z, t.z);
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) cols.push({ x, z, d: sp ? Math.hypot(x + 0.5 - sp.x, z + 0.5 - sp.z) : Math.hypot(x - f.x, z - f.z) });
  cols.sort((a, b) => a.d - b.d || a.x - b.x || a.z - b.z);
  for (const c of cols) for (let y = y1; y >= y0 && out.length < 48; y--) out.push({ x: c.x, y, z: c.z });
  return out;
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {}, S = api.sense, A = api.actions;
  if (!fn(A, 'dig')) return { ok: false, outcome: 'failure', reason: 'dig_primitive_unavailable' };
  const spFirst = arr(p.species) ? p.species.find((v) => typeof v === 'string' && v.trim() !== '') : (typeof p.species === 'string' ? p.species : '');
  const bnFirst = arr(p.blockNames) ? p.blockNames.find((v) => typeof v === 'string' && v.trim() !== '') : '';
  const mHint = String(p.mode ?? '').trim().toLowerCase() === 'logs' ? 'log' : '';
  const rawName = [p.blockName, p.targetName, p.targetKind, p.kind, bnFirst, spFirst, p.block, p.blockType, typeof p.target === 'string' ? p.target : '', mHint].find((v) => typeof v === 'string' && v.trim() !== '') ?? '';
  const collectDrops = p.collectDrops !== false && p.collect !== false;
  const maxDist = Math.max(2, Math.min(40, fl(Number(p.radius ?? p.range ?? p.maxDistance ?? 24) || 24)));
  const wantedCount = Math.max(1, Math.min(32, fl(Number(p.maxBlocks ?? p.maxCount ?? p.count ?? 4) || 4)));

  const parseC = (pos) => {
    const r = arr(pos) && pos.length >= 3 ? { x: pos[0], y: pos[1], z: pos[2] } : (pos && typeof pos === 'object' ? pos : null);
    if (!r) return null;
    const x = Number(r.x), y = Number(r.y), z = Number(r.z);
    return fin(x) && fin(y) && fin(z) ? { x: fl(x), y: fl(y), z: fl(z) } : null;
  };
  const expPos = [];
  const rawPatArg = [p.pattern, p.mode, p.style].find((v) => typeof v === 'string' && v.trim() !== '');
  const hasInvalidTypePat =
    (p.pattern !== undefined && typeof p.pattern !== 'string') ||
    (p.mode !== undefined && typeof p.mode !== 'string') ||
    (p.style !== undefined && typeof p.style !== 'string');
  const pat = typeof rawPatArg === 'string' ? rawPatArg.trim().toLowerCase() : '';
  const isDown = !hasInvalidTypePat && (
    /^(stairs_down|stair_down|mine_stairs|descend_stairs|down_stairs|下坡台阶|向下台阶|矿道台阶)$/.test(pat) ||
    (/^(stairs|stair|staircase|台阶|阶梯)$/.test(pat) && (String(p.slope ?? p.vertical ?? '').trim().toLowerCase() === 'down' || p.down === true))
  );
  const isStairs = !hasInvalidTypePat && !isDown && (/^(stairs|stair|stairs_up|stair_up|staircase|台阶|阶梯)$/.test(pat) || p.staircase === true || p.stairUp === true);
  const isTunnel = !hasInvalidTypePat && !isDown && !isStairs && /^(tunnel|horizontal|strip|strip_mine|corridor|straight|水平挖|水平矿道|平推|平挖|隧道)$/.test(pat);
  const isStraightDown = !hasInvalidTypePat && !isDown && !isStairs && !isTunnel && /^(straight_down|shaft_down|vertical_down|dig_down|dig_straight_down|垂直向下|脚底直挖|直挖向下|竖井向下)$/.test(pat);
  const isStraightUp = !hasInvalidTypePat && !isDown && !isStairs && !isTunnel && !isStraightDown && /^(straight_up|shaft_up|vertical_up|dig_up|dig_straight_up|垂直向上|头顶直挖|直挖向上|竖井向上)$/.test(pat);
  if (hasInvalidTypePat || (pat && !isDown && !isStairs && !isTunnel && !isStraightDown && !isStraightUp && pat !== 'logs')) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_pattern',
      detail: `dig_blocks 不支持 pattern/mode="${hasInvalidTypePat ? String(p.pattern ?? p.mode ?? p.style) : pat}"；请传 blockName、positions、from+to，或 pattern:"stairs_down"|"stairs_up"|"tunnel"（并显式指定 direction），或 "straight_down"|"straight_up"`,
    };
  }
  const DIRS = { n: [0, -1], north: [0, -1], 北: [0, -1], s: [0, 1], south: [0, 1], 南: [0, 1], e: [1, 0], east: [1, 0], 东: [1, 0], w: [-1, 0], west: [-1, 0], 西: [-1, 0], ne: [1, -1], northeast: [1, -1], 东北: [1, -1], nw: [-1, -1], northwest: [-1, -1], 西北: [-1, -1], se: [1, 1], southeast: [1, 1], 东南: [1, 1], sw: [-1, 1], southwest: [-1, 1], 西南: [-1, 1] };
  const rawArr = arr(p.positions) && p.positions.length ? p.positions : arr(p.targets) && p.targets.length ? p.targets : arr(p.blocks) && p.blocks.length ? p.blocks : arr(p.coords) && p.coords.length && typeof p.coords[0] !== 'number' ? p.coords : null;
  if (rawArr) { for (const pos of rawArr) { const q = parseC(pos); if (q) expPos.push(q); } }
  else if (arr(p.coords) && p.coords.length >= 3) { const q = parseC(p.coords); if (q) expPos.push(q); }
  else if (arr(p.offsets) && p.offsets.length) {
    const vO = await readV(api);
    if (vO?.position) {
      const fx = fl(vO.position.x), fy = fl(vO.position.y), fz = fl(vO.position.z);
      for (const o of p.offsets) if (o && typeof o === 'object') { const dx = Number(o.dx ?? o.x), dy = Number(o.dy ?? o.y ?? 0), dz = Number(o.dz ?? o.z); if (fin(dx) && fin(dy) && fin(dz)) expPos.push({ x: fx + fl(dx), y: fy + fl(dy), z: fz + fl(dz) }); }
    }
  } else if (!isStairs && !isDown && !isTunnel && !isStraightDown && !isStraightUp && fin(Number(p.dx)) && fin(Number(p.dz)) && !rawName) {
    const vO = await readV(api);
    if (vO?.position) {
      const fx = fl(vO.position.x), fy = fl(vO.position.y), fz = fl(vO.position.z);
      const dx = Math.sign(Number(p.dx) || 0), dy = Math.sign(Number(p.dy) || 0), dz = Math.sign(Number(p.dz) || 0);
      const layers = Math.max(1, Math.min(8, fl(Number(p.layers ?? p.steps ?? p.count ?? 3) || 3)));
      for (let i = 1; i <= layers; i += 1) { expPos.push({ x: fx + dx * i, y: fy + dy * i, z: fz + dz * i }, { x: fx + dx * i, y: fy + dy * i + 1, z: fz + dz * i }); }
    }
  } else if (p.position || (p.target && typeof p.target === 'object')) { const q = parseC(p.position || p.target); if (q) expPos.push(q); }
  else if (fin(Number(p.x)) && fin(Number(p.y)) && fin(Number(p.z))) expPos.push({ x: fl(Number(p.x)), y: fl(Number(p.y)), z: fl(Number(p.z)) });
  else if (p.from && p.to && fin(Number(p.from.x)) && fin(Number(p.to.x))) expPos.push(...expandBox(p.from, p.to, (await readV(api))?.position));

  let dug = 0, clr = 0, up = 0, dn = 0, adv = 0, trch = 0, pillarsPlaced = 0, drps = 0, veinDug = 0, lRsn = '', lDetail = '';
  const fails = [], dugOres = [], dugPosKeys = new Set(), generalExposedOres = [], generalExposedKeys = new Set();
  const abOut = (x = {}) => ({ ok: false, outcome: 'aborted', reason: 'aborted', dugCount: dug, ...x });
  const recordDigAdjacentOres = (pos, dr, excludeOreFamilySet = null) => {
    dugPosKeys.add(pKey(pos));
    const adjList = arr(dr?.adjacentOres) ? dr.adjacentOres : arr(dr?.output?.adjacentOres) ? dr.output.adjacentOres : [];
    for (const o of adjList) {
      if (!o || typeof o !== 'object') continue;
      const ox = fl(Number(o.x)), oy = fl(Number(o.y)), oz = fl(Number(o.z));
      if (!fin(ox) || !fin(oy) || !fin(oz)) continue;
      const oName = cleanBlockName(o.name);
      if (oName === '' || (excludeOreFamilySet && excludeOreFamilySet.has(oName))) continue;
      const k = `${ox},${oy},${oz}`;
      if (dugPosKeys.has(k) || generalExposedKeys.has(k) || generalExposedOres.length >= 12) continue;
      generalExposedKeys.add(k);
      generalExposedOres.push({ x: ox, y: oy, z: oz, name: oName });
    }
  };
  const isWaterHaz = (vn) => {
    const oxy = typeof vn?.oxygenLevel === 'number' && fin(vn.oxygenLevel) ? vn.oxygenLevel : vn?.oxygen;
    return vn?.inWater === true && typeof oxy === 'number' && fin(oxy) && oxy <= 8;
  };
  const digAir = async (pos, opts = null) => {
    const dr = await A.dig({
      position: pos,
      autoEquipTool: true,
      ...(opts?.allowOccluded ? { allowOccluded: true } : {}),
    });
    if (api.aborted) return 'aborted';
    if (isOk(dr)) {
      dug += 1;
      const beforeN = cleanBlockName(dr?.before ?? dr?.output?.before);
      const fam = oreFamilyOf(beforeN);
      if (fam !== null) dugOres.push({ x: pos.x, y: pos.y, z: pos.z, name: beforeN });
      recordDigAdjacentOres(pos, dr, fam ? new Set(fam) : null);
      return 'dug';
    }
    const r = String(dr?.reason ?? '');
    if (isAirDig(r)) { clr += 1; return 'air'; }
    lRsn = r || 'dig_failed';
    lDetail = typeof dr?.detail === 'string' ? dr.detail : '';
    fails.push({ ...pos, reason: lRsn });
    return 'failed';
  };
  const isGravityBlock = (name) => name === 'sand' || name === 'red_sand' || name === 'gravel' || name.endsWith('_concrete_powder') || name === 'suspicious_sand' || name === 'suspicious_gravel';
  const digAirWithBefore = async (pos) => {
    const dr = await A.dig({ position: pos, autoEquipTool: true });
    if (api.aborted) return { kind: 'aborted', before: '' };
    if (isOk(dr)) {
      dug += 1;
      const beforeN = cleanBlockName(dr?.before ?? dr?.output?.before);
      const fam = oreFamilyOf(beforeN);
      if (fam !== null) dugOres.push({ x: pos.x, y: pos.y, z: pos.z, name: beforeN });
      recordDigAdjacentOres(pos, dr, fam ? new Set(fam) : null);
      return { kind: 'dug', before: beforeN };
    }
    const r = String(dr?.reason ?? '');
    if (isAirDig(r)) { clr += 1; return { kind: 'air', before: '' }; }
    lRsn = r || 'dig_failed';
    lDetail = typeof dr?.detail === 'string' ? dr.detail : '';
    fails.push({ ...pos, reason: lRsn });
    return { kind: 'failed', before: '' };
  };
  /**
   * 挖掘目标方块并循环等待重挖上方塌落重力块（320ms * 8 窗口），返回 `'aborted' | 'failed' | 'air' | 'dug'`。
   */
  const digAirHandlingGravity = async (pos) => {
    const drInfo = await digAirWithBefore(pos);
    if (drInfo.kind === 'aborted' || drInfo.kind === 'failed' || drInfo.kind === 'air') {
      return drInfo.kind;
    }
    if (isGravityBlock(drInfo.before)) {
      let cleared = false;
      for (let gTry = 0; gTry < 8; gTry += 1) {
        const slept = await api.sleep(320);
        if (!slept || api.aborted) return 'aborted';
        const gRetry = await digAirWithBefore(pos);
        if (gRetry.kind === 'aborted') return 'aborted';
        if (gRetry.kind === 'air') {
          clr = Math.max(0, clr - 1);
          cleared = true;
          break;
        }
        if (gRetry.kind === 'failed') return 'failed';
        if (gRetry.kind === 'dug' && !isGravityBlock(gRetry.before)) {
          cleared = true;
          break;
        }
      }
      if (!cleared) {
        lRsn = 'gravity_collapse_limit';
        lDetail = '连续塌方超过重挖上限';
        fails.push({ ...pos, reason: lRsn });
        return 'failed';
      }
    }
    return 'dug';
  };
  const parseRequiredDir = (modeLabel) => {
    const hasNonStringDir =
      (p.direction !== undefined && p.direction !== null && typeof p.direction !== 'string') ||
      (p.dir !== undefined && p.dir !== null && typeof p.dir !== 'string');
    const rawDir = [p.direction, p.dir].find((v) => typeof v === 'string' && v.trim() !== '');
    const dirKey = typeof rawDir === 'string' ? rawDir.trim().toLowerCase() : '';
    const dirVec = !hasNonStringDir && dirKey ? DIRS[dirKey] : undefined;
    if (!dirVec) {
      return {
        ok: false,
        error: {
          ok: false,
          outcome: 'failure',
          reason: hasNonStringDir || dirKey ? 'invalid_direction' : 'missing_direction',
          detail: hasNonStringDir || dirKey
            ? `dig_blocks ${modeLabel}方向 direction="${hasNonStringDir ? String(p.direction ?? p.dir) : rawDir.trim()}" 无效；请传入 north/south/east/west/ne/nw/se/sw（或对应中文方位）`
            : `dig_blocks 使用 ${modeLabel}模式时必须显式传入 direction（如 north/south/east/west），不得省略`,
        },
      };
    }
    return { ok: true, dirVec };
  };
  const initOreScan = async (wantStop, stopOreNames) => {
    const preOreKeys = new Set();
    const preOreList = [];
    if (!wantStop) return { preOreKeys, preOreList };
    for (let k = 0; k < 32; k += 1) {
      const probe = await S.findBlock({ blockNames: stopOreNames, maxDistance: 5, minDy: -2, maxDy: 4, excludePositions: preOreList });
      if (api.aborted) return null;
      if (!probe?.found || !probe.position) break;
      const op = floorPos(probe.position), okKey = pKey(op);
      if (preOreKeys.has(okKey)) break;
      preOreKeys.add(okKey); preOreList.push(op);
    }
    return { preOreKeys, preOreList };
  };
  const probeNewlyExposedOre = async (cx, cy, cz, minYOff, maxYOff, hRad, scan, exposedKeys, exposedOres, stopOreNames) => {
    const stepExcl = [...scan.preOreList];
    const stepSeen = new Set();
    const curV = await readV(api);
    if (api.aborted) return 'aborted';
    const selfY = curV?.position ? fl(curV.position.y) : cy;
    const scanMaxDy = Math.max(3, (cy - selfY) + maxYOff);
    const scanMinDy = Math.min(-2, (cy - selfY) + minYOff);
    const scanDist = Math.max(4, Math.ceil(Math.abs(cy - selfY)) + hRad + 1);
    for (let pTry = 0; pTry < 8; pTry += 1) {
      const oreProbe = await S.findBlock({ blockNames: stopOreNames, maxDistance: scanDist, minDy: scanMinDy, maxDy: scanMaxDy, excludePositions: stepExcl });
      if (api.aborted) return 'aborted';
      if (!oreProbe?.found || !oreProbe.position) break;
      const op = floorPos(oreProbe.position), oKey = pKey(op);
      if (scan.preOreKeys.has(oKey) || exposedKeys.has(oKey) || stepSeen.has(oKey)) break;
      stepSeen.add(oKey); stepExcl.push(op);
      if (Math.abs(op.x - cx) <= hRad && Math.abs(op.z - cz) <= hRad && op.y >= cy + minYOff && op.y <= cy + maxYOff) {
        exposedKeys.add(oKey);
        exposedOres.push({ x: op.x, y: op.y, z: op.z, name: cleanBlockName(oreProbe.name) });
        return 'hit';
      }
    }
    return 'none';
  };

  if ((isDown || isStairs || isTunnel) && !expPos.length) {
    const dirRes = parseRequiredDir(isTunnel ? '水平矿道(tunnel)' : 'stairs_up / stairs_down');
    if (!dirRes.ok) return dirRes.error;
    const [dx, dz] = dirRes.dirVec;
    const vSt = await readV(api);
    if (!vSt?.position) {
      return { ok: false, outcome: 'failure', reason: 'invalid_position', detail: `无法读取当前位置以生成${isTunnel ? '水平矿道' : isDown ? '下坡矿道' : '上坡台阶'}` };
    }
    const [fx, fy, fz] = [fl(vSt.position.x), fl(vSt.position.y), fl(vSt.position.z)];
    const stepCount = Math.max(1, Math.min((isDown || isTunnel) ? 16 : 10, fl(Number(p.steps ?? p.maxSteps ?? p.length ?? p.maxBlocks ?? p.count ?? ((isDown || isTunnel) ? 6 : 4)) || ((isDown || isTunnel) ? 6 : 4))));
    const wantTorches = (isDown || isTunnel) && p.placeTorches !== false;
    const wantStopOnOre = (isDown || isTunnel) && p.stopOnOre !== false && fn(S, 'findBlock');
    const stopOreNames = p.stopOnCopper === true ? VALUABLE_STAIRS_ORES : DEFAULT_STOP_ORES;
    const tReq = isTunnel ? stepCount * (dx !== 0 && dz !== 0 ? 4 : 2) : (isDown ? stepCount * 3 : stepCount * 3 + 1);
    const oreScan = await initOreScan(wantStopOnOre, stopOreNames);
    if (oreScan === null) return abOut({ totalRequested: tReq });
    const exposedOres = [], exposedKeys = new Set();
    const progKey = isTunnel ? 'stepsAdvanced' : isDown ? 'stepsDescended' : 'stepsClimbed';
    const curProg = () => (isTunnel ? adv : isDown ? dn : up);
    const abSt = () => abOut({ [progKey]: curProg(), totalRequested: tReq });
    const isWalkableOrdinaryTorchAt = async (pos) => {
      if (!fn(S, 'inspectBlock')) return false;
      try {
        const blk = await S.inspectBlock({ position: pos });
        if (api.aborted || !blk?.found) return false;
        return WALKABLE_TORCH_NAMES.has(cleanBlockName(blk.name));
      } catch {
        return false;
      }
    };

    if (isStairs) {
      const headPos = { x: fx, y: fy + 2, z: fz };
      const skipTorch = await isWalkableOrdinaryTorchAt(headPos);
      if (api.aborted) return abOut({ totalRequested: tReq });
      if (skipTorch) {
        clr += 1;
      } else if ((await digAirHandlingGravity(headPos)) === 'aborted') {
        return abOut({ totalRequested: tReq });
      }
    }
    let moveBlocked = false;
    let reachedSurface = false;
    const slope = isTunnel ? 0 : (isDown ? -1 : 1);
    for (let i = 1; i <= stepCount; i += 1) {
      if (api.aborted) return abSt();
      const dugBeforeStep = dug;
      const vn = await readV(api);
      if ((isDown || isTunnel) && isWaterHaz(vn)) { lRsn = 'water_hazard'; lDetail = ''; break; }
      const [sx, sz, stepY] = [fx + dx * i, fz + dz * i, fy + slope * i];
      if (vn?.position && Math.hypot(vn.position.x - (sx + 0.5), vn.position.y + (isStairs ? 1.2 : 1.62) - (stepY + (isTunnel ? 1.0 : 1.5)), vn.position.z - (sz + 0.5)) > 4.2) {
        await A.moveNear({ position: { x: fx + dx * (i - 1) + 0.5, y: fy + slope * (i - 1), z: fz + dz * (i - 1) + 0.5 }, distance: 0.9, verticalTolerance: 1.5, bypassBlacklist: true, ...(isTunnel ? { maxDropDown: 0 } : isDown ? { maxDropDown: 2 } : {}), timeoutMs: 5000 });
        if (api.aborted) return abSt();
      }
      const ys = isTunnel ? [fy + 1, fy] : (isDown ? [stepY + 2, stepY + 1, stepY] : [stepY + 2, stepY + 1, stepY]);
      const diagCols = isTunnel ? [fy + 1, fy] : [stepY + 2, stepY + 1];
      const cols = (isDown || isTunnel) && dx !== 0 && dz !== 0
        ? (isTunnel ? [[sx - dx, sz, diagCols], [sx, sz, ys]] : [[sx, sz, ys], [sx - dx, sz, diagCols]])
        : [[sx, sz, ys]];
      let blk = false;
      for (const [cx, cz, yList] of cols) {
        const deferredYs = [];
        for (let yi = 0; yi < yList.length; yi += 1) {
          const ty = yList[yi];
          const targetPos = { x: cx, y: ty, z: cz };
          const skipTorch = await isWalkableOrdinaryTorchAt(targetPos);
          if (api.aborted) return abSt();
          if (skipTorch) {
            clr += 1;
            continue;
          }
          const failLenBefore = fails.length;
          const r = await digAirHandlingGravity(targetPos);
          if (r === 'aborted') return abSt();
          if (r === 'failed') {
            // 上坡台阶自上而下挖掘时，顶格 stepY+2 在顶棚矿洞里可能被下方 stepY+1 挡住视线；
            // 暂缓该格，先清掉下方可见格打开视线，再立即回挖该顶格（无遮挡时仍严格保持自上而下顺序）。
            if (isStairs && lRsn === 'line_of_sight_blocked' && yi < yList.length - 1) {
              if (fails.length > failLenBefore) fails.length = failLenBefore;
              lRsn = '';
              lDetail = '';
              deferredYs.push(ty);
              continue;
            }
            blk = true;
            break;
          }
        }
        if (blk) break;
        for (const ty of deferredYs) {
          const r = await digAirHandlingGravity({ x: cx, y: ty, z: cz });
          if (r === 'aborted') return abSt();
          if (r === 'failed') { blk = true; break; }
        }
        if (blk) break;
      }
      if (blk) break;
      if (isStairs && fn(S, 'inspectBlock') && fn(A, 'place')) {
        // 前方台阶踏面下方若是空坑/水域，先顺手用背包里的便宜石/土垫实（最多补 2 格深），避免 moveNear(exactY) 踏空卡死。
        try {
          const sup1 = await S.inspectBlock({ position: { x: sx, y: stepY - 1, z: sz } });
          if (api.aborted) return abSt();
          const needSup1 =
            sup1?.found === true &&
            (sup1?.boundingBox === 'empty' || isPassableStepSupport(sup1?.name));
          if (needSup1) {
            const stepDug = dug - dugBeforeStep;
            if (stepDug === 0) {
              // 若本级一格未挖且前脚正上方已透天（0..5 格均已加载且可通过、0..10 格无实心顶盖），说明已凿穿地表，停止继续往半空垫楼梯。
              const prevX = sx - dx;
              const prevZ = sz - dz;
              let loadedAirPrefix = 0;
              let hitSolidRoof = false;
              for (let k = 0; k <= 10; k += 1) {
                const skyBlk = await S.inspectBlock({ position: { x: prevX, y: stepY + k, z: prevZ } });
                if (api.aborted) return abSt();
                if (skyBlk?.found !== true) break;
                const passable = skyBlk.boundingBox === 'empty' || isPassableStepSupport(skyBlk.name);
                if (!passable) {
                  hitSolidRoof = true;
                  break;
                }
                if (k === loadedAirPrefix) loadedAirPrefix += 1;
              }
              if (!hitSolidRoof && loadedAirPrefix >= 6) {
                reachedSurface = true;
                break;
              }
            }
            const filler = await pickStairStepFiller(S);
            if (api.aborted) return abSt();
            if (filler !== null) {
              const sup2 = await S.inspectBlock({ position: { x: sx, y: stepY - 2, z: sz } });
              if (api.aborted) return abSt();
              if (
                sup2?.found === true &&
                (sup2?.boundingBox === 'empty' || isPassableStepSupport(sup2?.name))
              ) {
                const p2 = await A.place({ itemName: filler, position: { x: sx, y: stepY - 2, z: sz } });
                if (api.aborted) return abSt();
                if (p2 && p2.ok === false && p2.reason === 'protected_zone') {
                  lRsn = 'protected_zone';
                  lDetail = typeof p2.detail === 'string' ? p2.detail : '';
                  moveBlocked = true;
                  break;
                }
              }
              const p1 = await A.place({ itemName: filler, position: { x: sx, y: stepY - 1, z: sz } });
              if (api.aborted) return abSt();
              if (p1 && p1.ok === false && p1.reason === 'protected_zone') {
                lRsn = 'protected_zone';
                lDetail = typeof p1.detail === 'string' ? p1.detail : '';
                moveBlocked = true;
                break;
              }
            }
          }
        } catch {
          /* 垫脚失败不中断，交由后续 moveNear 判定 */
        }
      }
      const mvArgs = { position: { x: sx + 0.5, y: stepY, z: sz + 0.5 }, verticalTolerance: 1.5, bypassBlacklist: true, ...(isTunnel ? { maxDropDown: 0 } : isDown ? { maxDropDown: 2 } : {}) };
      let mv = await A.moveNear({ ...mvArgs, distance: 0.75, exactY: true, timeoutMs: 5000 });
      if (api.aborted) return abSt();
      if (!isOk(mv) && i < stepCount) { mv = await A.moveNear({ ...mvArgs, distance: 1.1, timeoutMs: 4000 }); if (api.aborted) return abSt(); }
      const vp = await readV(api);
      const hOk = Boolean(vp?.position && Math.hypot(vp.position.x - (sx + 0.5), vp.position.z - (sz + 0.5)) <= 1.35);
      const yOk = Boolean(vp?.position && (isTunnel ? Math.abs(vp.position.y - fy) <= 0.6 : isDown ? (vp.position.y <= stepY + 0.35 && vp.position.y >= stepY - 0.5) : vp.position.y >= stepY - 0.2));
      const movedOk = isTunnel ? (yOk && (isOk(mv) || hOk)) : (isOk(mv) || (hOk && yOk));
      if (movedOk) {
        if (isTunnel) adv += 1;
        else if (isDown) dn += 1;
        else up += 1;
        if (wantTorches && curProg() % 6 === 0 && fn(A, 'place')) try { if (isOk(await A.place({ itemName: 'torch', position: { x: sx, y: stepY, z: sz } }))) trch += 1; } catch {}
      } else { moveBlocked = true; lRsn = mv?.reason || (isTunnel ? 'tunnel_blocked' : isDown ? 'stairs_down_blocked' : 'stairs_blocked'); lDetail = typeof mv?.detail === 'string' ? mv.detail : ''; break; }
      if (wantStopOnOre && dug > 0) {
        const probeState = await probeNewlyExposedOre(sx, stepY, sz, -1, isTunnel ? 2 : 3, 2, oreScan, exposedKeys, exposedOres, stopOreNames);
        if (probeState === 'aborted') return abSt();
        if (probeState === 'hit') break;
      }
    }
    if ((isDown || isTunnel) && collectDrops && dug > 0 && !api.aborted) {
      drps += await collectNearbyDrops(api, { maxDistance: 5, allowOpenDoors: false, avoidWater: true });
    }
    const remDrops = dug > 0 && !api.aborted ? await scanRemainingDrops(api) : {};
    const stepProg = curProg();
    const sOk = isTunnel
      ? (!moveBlocked && lRsn === '' && fails.length === 0 && (stepProg > 0 || dug > 0 || clr > 0))
      : lRsn === 'protected_zone'
        ? false
        : ((reachedSurface && (stepProg > 0 || dug > 0 || clr > 0)) || (!moveBlocked && fails.length === 0 && (stepProg > 0 || dug > 0 || clr > 0)) || (stepProg >= 1 && dug > 0));
    const resolvedExposedOres =
      exposedOres.length > 0
        ? exposedOres
        : generalExposedOres.filter((o) => !dugPosKeys.has(`${o.x},${o.y},${o.z}`));
    return {
      ok: sOk, outcome: sOk ? 'success' : 'failure', status: exposedOres.length > 0 ? 'ore_exposed' : sOk ? 'dug' : (dug > 0 || stepProg > 0) ? 'partial' : 'dig_failed',
      ...(resolvedExposedOres.length > 0 ? { exposedOres: resolvedExposedOres } : {}),
      ...(reachedSurface ? { reason: 'reached_surface' } : (sOk && dug === 0 && fails.length === 0 && exposedOres.length === 0 ? { reason: isTunnel ? 'tunnel_already_clear' : 'stairs_already_clear' } : {})),
      ...(!sOk ? { reason: lRsn || (isTunnel ? 'tunnel_blocked' : isDown ? 'stairs_down_blocked' : 'stairs_blocked'), ...(lDetail !== '' ? { detail: lDetail } : {}) } : {}),
      dugCount: dug, alreadyClearCount: clr, [progKey]: stepProg, ...((isDown || isTunnel) ? { torchesPlaced: trch } : {}), totalRequested: tReq, dropsPicked: drps, ...remDrops, failedPositions: fails,
    };
  }

  if ((isStraightDown || isStraightUp) && !expPos.length) {
    const downV = isStraightDown;
    const vSt = await readV(api);
    if (!vSt?.position) {
      return { ok: false, outcome: 'failure', reason: 'invalid_position', detail: `无法读取当前位置以执行${downV ? '垂直向下直挖' : '垂直向上直挖'}` };
    }
    const [fx, fy, fz] = [fl(vSt.position.x), fl(vSt.position.y), fl(vSt.position.z)];
    const stepCount = Math.max(1, Math.min(downV ? 16 : 12, fl(Number(p.steps ?? p.maxSteps ?? p.length ?? p.depth ?? p.height ?? p.count ?? (downV ? 6 : 4)) || (downV ? 6 : 4))));
    const wantStopOnOre = p.stopOnOre !== false && fn(S, 'findBlock');
    const stopOreNames = p.stopOnCopper === true ? VALUABLE_STAIRS_ORES : DEFAULT_STOP_ORES;
    const wantPillar = !downV && p.pillarUp !== false;
    const tReq = stepCount;
    const oreScan = await initOreScan(wantStopOnOre, stopOreNames);
    if (oreScan === null) return abOut({ totalRequested: tReq });
    const exposedOres = [], exposedKeys = new Set();
    const progKey = downV ? 'stepsDescended' : 'stepsClimbed';
    const curProg = () => (downV ? dn : up);
    const abV = () => abOut({ [progKey]: curProg(), ...(!downV ? { pillarsPlaced } : {}), totalRequested: tReq });

    let droppedIntoCavity = false, droppedBlocks = 0, expectedY = fy, nextUpY = fy + 2;
    for (let i = 1; i <= stepCount; i += 1) {
      if (api.aborted) return abV();
      const vn = await readV(api);
      if (isWaterHaz(vn)) { lRsn = 'water_hazard'; lDetail = ''; break; }

      if (downV) {
        const curY = vn?.position ? fl(vn.position.y) : expectedY;
        if (i > 1 && curY < expectedY - 1) {
          droppedIntoCavity = true;
          droppedBlocks = expectedY - curY;
          lRsn = 'dropped_into_cavity';
          lDetail = `脚下出现空洞，垂直跌落了 ${droppedBlocks} 格，已立即停止直挖`;
          break;
        }
        const targetPos = { x: fx, y: (curY < expectedY ? curY : expectedY) - 1, z: fz };
        if (vn?.position && eyeDist(vn, targetPos) > 4.6) {
          lRsn = 'out_of_reach';
          lDetail = '脚下目标超出触及距离，已停止垂直向下直挖';
          break;
        }
        const dr = await digAir(targetPos);
        if (dr === 'aborted') return abV();
        if (dr === 'failed') break;
        expectedY = targetPos.y;
        let postV = await readV(api);
        let postY = postV?.position ? fl(postV.position.y) : expectedY;
        for (let settle = 0; settle < 9; settle += 1) {
          if (postV?.airborne !== true && postY <= expectedY) break;
          const slept = await api.sleep(40);
          if (!slept || api.aborted) return abV();
          postV = await readV(api);
          postY = postV?.position ? fl(postV.position.y) : expectedY;
        }
        if (postY < expectedY - 1) {
          dn += 1;
          droppedIntoCavity = true;
          droppedBlocks = expectedY - postY;
          lRsn = 'dropped_into_cavity';
          lDetail = `脚下出现空洞，垂直跌落了 ${droppedBlocks} 格，已立即停止直挖`;
          break;
        }
        if (dr === 'dug' || postY <= expectedY) {
          dn += 1;
        }
        if (wantStopOnOre && dug > 0) {
          const probeState = await probeNewlyExposedOre(fx, targetPos.y, fz, -1, 2, 2, oreScan, exposedKeys, exposedOres, stopOreNames);
          if (probeState === 'aborted') return abV();
          if (probeState === 'hit') break;
        }
      } else {
        const targetPos = { x: fx, y: nextUpY, z: fz };
        let curV = vn;
        if (curV?.position && eyeDist(curV, targetPos) > 4.6) {
          if (wantPillar && fn(A, 'pillarScaffold')) {
            const prPre = await A.pillarScaffold({ count: 1, maxHeightDelta: 1, allowCheapFromInventory: true });
            if (api.aborted) return abV();
            if (isOk(prPre) && Number(prPre?.heightGained ?? 0) > 0) pillarsPlaced += Number(prPre.heightGained ?? 1) || 1;
            curV = (await readV(api)) || curV;
          }
          if (curV?.position && eyeDist(curV, targetPos) > 4.6) {
            lRsn = 'out_of_reach_no_scaffold';
            lDetail = '头顶目标超出触及距离且无法继续垫脚上升，已停止垂直向上直挖';
            break;
          }
        }
        const drKind = await digAirHandlingGravity(targetPos);
        if (drKind === 'aborted') return abV();
        if (drKind === 'failed') break;
        up += 1;
        if (wantStopOnOre && dug > 0) {
          const probeState = await probeNewlyExposedOre(fx, targetPos.y, fz, -1, 1, 2, oreScan, exposedKeys, exposedOres, stopOreNames);
          if (probeState === 'aborted') return abV();
          if (probeState === 'hit') break;
        }
        let ceilingRefilled = false;
        if (wantPillar && i < stepCount && fn(A, 'pillarScaffold')) {
          const pr = await A.pillarScaffold({ count: 1, maxHeightDelta: 1, allowCheapFromInventory: true });
          if (api.aborted) return abV();
          if (isOk(pr) && Number(pr?.heightGained ?? 0) > 0) {
            pillarsPlaced += Number(pr.heightGained ?? 1) || 1;
          } else if (pr?.reason === 'ceiling_blocked') {
            ceilingRefilled = true;
          }
        }
        if (!ceilingRefilled) {
          nextUpY += 1;
        }
      }
    }
    if (!api.aborted && !expPos.length && fn(A, 'reclaimScaffolds')) {
    try {
      const vPending = await readV(api);
      if (!api.aborted && (vPending?.pendingTreeScaffolds ?? 0) > 0) {
        const rLeft = await A.reclaimScaffolds({ positions: [], includeActive: true, onlyOrigin: 'tree', maxDistance: 14 });
        if (!api.aborted && arr(rLeft?.remainingPositions) && rLeft.remainingPositions.length > 0) {
          let topL = rLeft.remainingPositions[0];
          for (const q of rLeft.remainingPositions) if (q.y > topL.y) topL = q;
          if (fn(A, 'moveNear')) {
            await A.moveNear({ position: { x: topL.x + 0.5, y: topL.y, z: topL.z + 0.5 }, distance: 2.5, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 5000 }).catch(() => {});
          }
          if (!api.aborted) {
            await A.reclaimScaffolds({ positions: rLeft.remainingPositions, includeActive: true, onlyOrigin: 'tree', maxDistance: 14 });
          }
        }
      }
    } catch {}
  }

  if (collectDrops && dug > 0 && !api.aborted) drps += await collectNearbyDrops(api);
    const remDrops = dug > 0 && !api.aborted ? await scanRemainingDrops(api) : {};
    const stepProg = curProg();
    const sOk = !droppedIntoCavity && lRsn === '' && fails.length === 0 && (stepProg > 0 || dug > 0 || clr > 0);
    const resolvedExposedOres =
      exposedOres.length > 0
        ? exposedOres
        : generalExposedOres.filter((o) => !dugPosKeys.has(`${o.x},${o.y},${o.z}`));
    return {
      ok: sOk,
      outcome: sOk ? 'success' : 'failure',
      status: droppedIntoCavity ? 'partial' : exposedOres.length > 0 ? 'ore_exposed' : sOk ? 'dug' : stepProg > 0 ? 'partial' : 'dig_failed',
      ...(resolvedExposedOres.length > 0 ? { exposedOres: resolvedExposedOres } : {}),
      ...(droppedIntoCavity ? { droppedIntoCavity: true, droppedBlocks } : {}),
      ...(!sOk ? { reason: lRsn || 'dig_failed', ...(lDetail !== '' ? { detail: lDetail } : {}) } : {}),
      dugCount: dug, alreadyClearCount: clr, [progKey]: stepProg, ...(!downV ? { pillarsPlaced } : {}), totalRequested: tReq, dropsPicked: drps, ...remDrops, failedPositions: fails,
    };
  }

  let earlyDetail = '';
  let explicitDropped = 0;
  if (expPos.length > 0) {
    const capped = expPos.slice(0, 96), cleared = []; let consecF = 0;
    explicitDropped = Math.max(0, expPos.length - capped.length);
    for (const pos of capped) {
      if (api.aborted) return abOut({ totalRequested: capped.length });
      let vn = await readV(api);
      const eyeD = (v) => (v?.position ? eyeDist(v, pos) : 0);
      if (vn?.position && eyeD(vn) > 4.2) {
        let moved = false, lastMR = '';
        for (let ci = cleared.length - 1; ci >= 0; ci -= 1) {
          const c = cleared[ci];
          if (Math.hypot(c.x - pos.x, c.z - pos.z) > 3.2 || Math.abs(c.y - pos.y) > 2) continue;
          const sm = await A.moveNear({ position: { x: c.x + 0.5, y: c.y, z: c.z + 0.5 }, distance: 0.9, verticalTolerance: 1.5, maxDropDown: 2, bypassBlacklist: true, timeoutMs: 5000 });
          if (api.aborted) return abOut({ totalRequested: capped.length });
          vn = (await readV(api)) || vn;
          if (eyeD(vn) <= 4.3 || isOk(sm)) { moved = eyeD(vn) <= 4.3; if (moved) break; }
          lastMR = sm?.reason || lastMR;
        }
        if (!moved) {
          const mv = await A.moveNear({ position: { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 }, distance: 3.0, verticalTolerance: 2, bypassBlacklist: true, timeoutMs: 6000 });
          if (api.aborted) return abOut({ totalRequested: capped.length });
          vn = (await readV(api)) || vn;
          if (isOk(mv) || eyeD(vn) <= 4.5) moved = true; else lastMR = mv?.reason || lastMR || 'move_failed';
        }
        if (!moved && eyeD(vn) > 4.5) {
          lRsn = lastMR || 'move_failed'; lDetail = ''; fails.push({ ...pos, reason: lRsn });
          if (++consecF >= 3) { earlyDetail = '连续多格无法走到目标挖掘位置（若在向下挖矿道，每级须开 3 格净空或改用 pattern:"stairs_down"）'; break; }
          continue;
        }
      }
      const r = await digAir(pos, { allowOccluded: true });
      if (r === 'aborted') return abOut({ totalRequested: capped.length });
      if (r === 'dug' || r === 'air') { cleared.push(pos); consecF = 0; }
    }
    const maxVein = Math.max(1, Math.min(32, fl(Number(p.maxVeinBlocks ?? 16) || 16)));
    if (p.followVein !== false && dugOres.length > 0 && fails.length === 0 && fn(S, 'findBlock') && !api.aborted) {
      const famSet = new Set();
      for (const o of dugOres) for (const fnm of (oreFamilyOf(o.name) || [o.name])) famSet.add(fnm);
      const famNames = [...famSet];
      const veinExcl = [...capped.map((q) => floorPos(q))], seenV = new Set(veinExcl.map(pKey));
      let nonAdjSkips = 0;
      while (veinDug < maxVein && nonAdjSkips < 24 && !api.aborted) {
        const fb = await S.findBlock({ blockNames: famNames, maxDistance: 8, minDy: -4, maxDy: 4, excludePositions: veinExcl });
        if (api.aborted) return abOut({ totalRequested: capped.length });
        if (!fb?.found || !fb.position) break;
        const vp = floorPos(fb.position), vk = pKey(vp), fbName = cleanBlockName(fb.name);
        if (seenV.has(vk)) break;
        seenV.add(vk); veinExcl.push(vp);
        const adj = dugOres.some((o) =>
          Math.abs(vp.x - o.x) <= 1 && Math.abs(vp.y - o.y) <= 1 && Math.abs(vp.z - o.z) <= 1 &&
          (oreFamilyOf(o.name)?.includes(fbName) ?? cleanBlockName(o.name) === fbName));
        if (!adj) { nonAdjSkips += 1; continue; }
        let vn = await readV(api);
        if (vn?.position && eyeDist(vn, vp) > 4.2) {
          const mv = await A.moveNear({ position: { x: vp.x + 0.5, y: vp.y, z: vp.z + 0.5 }, distance: 3.0, verticalTolerance: 2, timeoutMs: 6000 });
          if (api.aborted) return abOut({ totalRequested: capped.length });
          vn = (await readV(api)) || vn;
          if (!isOk(mv) && eyeDist(vn, vp) > 4.5) break;
        }
        const vr = await A.dig({ position: vp, autoEquipTool: true });
        if (api.aborted) return abOut({ totalRequested: capped.length });
        if (isOk(vr)) {
          dug += 1; veinDug += 1;
          dugOres.push({ ...vp, name: cleanBlockName(vr?.before ?? vr?.output?.before ?? fb.name) });
          recordDigAdjacentOres(vp, vr, famSet);
        } else {
          const vReason = vr?.reason || '';
          if (vReason === 'insufficient_tool_tier' || vReason === 'aborted' || vReason === 'protected_zone' || vReason === 'adjacent_fluid') {
            lRsn = vReason;
            lDetail = typeof vr?.detail === 'string' ? vr.detail : '';
            break;
          }
          nonAdjSkips += 1;
        }
      }
    }
  } else {
    const cands = resolveCands(rawName);
    if (!cands.length) return { ok: false, outcome: 'failure', reason: 'invalid_position', detail: '请提供 positions、from/to 或 blockName' };
    const excl = [], seen = new Set(), isLogT = cands.some(isLogName);
    const tSt = { dugCount: 0, dropsPicked: 0, collectDrops, failedPositions: fails, lastReason: lRsn, lastDetail: lDetail };
    let protectedSkips = 0;
    const finishTree = p.finishTree !== false;
    for (let iter = 0; iter < wantedCount + 8 && dug < wantedCount && !api.aborted;) {
      if (finishTree && isLogT && fn(S, 'scanNaturalTree')) {
        const sArgs = { maxDistance: maxDist, excludePositions: excl };
        if (cands !== LOGS && cands.length === 1) sArgs.species = cands[0];
        const tree = await S.scanNaturalTree(sArgs);
        if (api.aborted) break;
        if (tree?.found && arr(tree.logs) && tree.logs.length > 0) {
          tSt.dugCount = dug; tSt.dropsPicked = drps; tSt.lastReason = lRsn; tSt.lastDetail = lDetail;
          await fellWholeScannedTree(api, tree, seen, excl, tSt);
          dug = tSt.dugCount; drps = tSt.dropsPicked; lRsn = tSt.lastReason; lDetail = tSt.lastDetail;
          iter += 1;
          if (api.aborted) break; continue;
        }
      }
      const vs = await readV(api), sf = vs?.position ? floorPos(vs.position) : null;
      let target = null;
      if (fn(S, 'findBlock')) {
        let fb = await S.findBlock({ blockNames: cands, maxDistance: maxDist, minDy: 0, excludePositions: excl });
        if (api.aborted) break;
        if (!fb?.found || !fb.position) {
          fb = await S.findBlock({ blockNames: cands, maxDistance: maxDist, minDy: -1, excludePositions: excl });
          if (api.aborted) break;
          if (fb?.found && fb.position && sf) {
            const f = floorPos(fb.position);
            if (f.x === sf.x && f.z === sf.z && f.y < sf.y) {
              const uk = pKey(f); if (!seen.has(uk)) { seen.add(uk); excl.push(f); }
              fb = await S.findBlock({ blockNames: cands, maxDistance: maxDist, minDy: -1, excludePositions: excl });
              if (api.aborted) break;
            }
          }
        }
        if (fb?.found && fb.position) { const f = floorPos(fb.position); if (!(sf && f.x === sf.x && f.z === sf.z && f.y < sf.y)) target = fb; }
      }
      if (!target?.position) { lRsn = dug > 0 ? 'no_more_targets' : (lRsn || 'no_target_block'); break; }
      const tp = floorPos(target.position), k = pKey(tp);
      if (!seen.has(k)) { seen.add(k); excl.push(tp); }
      if (isLogT && fn(S, 'scanNaturalTree')) {
        const logChk = await S.scanNaturalTree({ position: tp, maxDy: 14 });
        if (api.aborted) break;
        if (logChk?.rejectedReason === 'player_building_protected' || logChk?.rejectedReason === 'not_natural_ground') {
          lRsn = logChk.rejectedReason;
          lDetail = '';
          if (++protectedSkips >= 16) break;
          continue;
        }
        if (finishTree && logChk?.found && logChk?.isNatural && arr(logChk.logs) && logChk.logs.length > 0) {
          tSt.dugCount = dug; tSt.dropsPicked = drps; tSt.lastReason = lRsn; tSt.lastDetail = lDetail;
          await fellWholeScannedTree(api, logChk, seen, excl, tSt);
          dug = tSt.dugCount; drps = tSt.dropsPicked; lRsn = tSt.lastReason; lDetail = tSt.lastDetail;
          iter += 1;
          if (api.aborted) break;
          continue;
        }
      }
      iter += 1;
      const appY = sf && tp.y > sf.y + 1 ? sf.y : tp.y;
      const hp = typeof vs?.health === 'number' && fin(vs.health) ? vs.health : 20, dCap = hp >= 14 ? 4 : 3;
      const mvB = { position: { x: tp.x + 0.5, y: appY, z: tp.z + 0.5 }, verticalTolerance: 2, allowParkour: true, bypassBlacklist: true, maxDropDown: dCap, timeoutMs: 8000 };
      let mv = await A.moveNear({ ...mvB, distance: 2.2 });
      if (api.aborted) break;
      if (!isOk(mv) && isRetry(mv)) { mv = await A.moveNear({ ...mvB, distance: 2.6, ...(isLogT ? {} : { allowPlace: true }) }); if (api.aborted) break; }
      if (!isOk(mv)) { lRsn = mv?.reason || 'move_failed'; lDetail = typeof mv?.detail === 'string' ? mv.detail : ''; fails.push({ ...tp, reason: lRsn }); continue; }
      const dr = await A.dig({ position: tp, autoEquipTool: true });
      if (api.aborted) break;
      if (isOk(dr)) {
        dug += 1;
        const reqOreExcl = new Set();
        for (const c of cands) { const f = oreFamilyOf(c); if (f) for (const fnm of f) reqOreExcl.add(fnm); }
        recordDigAdjacentOres(tp, dr, reqOreExcl.size > 0 ? reqOreExcl : null);
      } else { lRsn = dr?.reason || 'dig_failed'; lDetail = typeof dr?.detail === 'string' ? dr.detail : ''; fails.push({ ...tp, reason: lRsn }); }
    }
  }

  if (!api.aborted && !expPos.length && fn(A, 'reclaimScaffolds')) {
    try {
      const vPending = await readV(api);
      if (!api.aborted && (vPending?.pendingTreeScaffolds ?? 0) > 0) {
        const rLeft = await A.reclaimScaffolds({ positions: [], includeActive: true, onlyOrigin: 'tree', maxDistance: 14 });
        if (!api.aborted && arr(rLeft?.remainingPositions) && rLeft.remainingPositions.length > 0) {
          let topL = rLeft.remainingPositions[0];
          for (const q of rLeft.remainingPositions) if (q.y > topL.y) topL = q;
          if (fn(A, 'moveNear')) {
            await A.moveNear({ position: { x: topL.x + 0.5, y: topL.y, z: topL.z + 0.5 }, distance: 2.5, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 5000 }).catch(() => {});
          }
          if (!api.aborted) {
            await A.reclaimScaffolds({ positions: rLeft.remainingPositions, includeActive: true, onlyOrigin: 'tree', maxDistance: 14 });
          }
        }
      }
    } catch {}
  }

  if (collectDrops && dug > 0 && !api.aborted) drps += await collectNearbyDrops(api);
  const remDrops = dug > 0 && !api.aborted ? await scanRemainingDrops(api) : {};
  const tReq = expPos.length > 0 ? Math.min(96, expPos.length) : wantedCount;
  if (expPos.length > 0 && dug === 0 && clr > 0 && fails.length === 0) {
    return { ok: true, outcome: 'success', status: 'dug', reason: 'already_clear', dugCount: 0, alreadyClearCount: clr, totalRequested: tReq, ...(explicitDropped > 0 ? { truncated: true, droppedCount: explicitDropped } : {}), dropsPicked: drps, failedPositions: fails };
  }
  const finalExposedOres = generalExposedOres.filter((o) => !dugPosKeys.has(`${o.x},${o.y},${o.z}`));
  const allOk = expPos.length > 0 ? ((dug > 0 || clr > 0) && fails.length === 0) : dug > 0;
  return {
    ok: allOk, outcome: allOk ? 'success' : 'failure', status: allOk ? 'dug' : dug > 0 ? 'partial' : 'dig_failed',
    dugCount: dug, ...(veinDug > 0 ? { veinDugCount: veinDug } : {}), ...(clr > 0 ? { alreadyClearCount: clr } : {}), totalRequested: tReq, ...(explicitDropped > 0 ? { truncated: true, droppedCount: explicitDropped } : {}), dropsPicked: drps, ...remDrops,
    ...(finalExposedOres.length > 0 ? { exposedOres: finalExposedOres } : {}), failedPositions: fails,
    ...(allOk ? {} : { reason: lRsn || 'dig_failed' }), ...((earlyDetail || lDetail) !== '' ? { detail: earlyDetail || lDetail } : {}),
  };
}
