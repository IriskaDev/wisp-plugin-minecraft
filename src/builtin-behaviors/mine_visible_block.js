/**
 * 内置行动脚本：寻找视野内指定类型方块、靠近、转向并挖掘。
 * 遇到结果不明（outcomeUnknown）时诚实上报，不盲目重试。
 */

export const meta = {
  name: 'mine_visible_block',
  description: '寻找视野内指定类型方块、靠近、转向并挖掘；支持 count 一次连续采多块。',
  params: {
    blockName: {
      type: 'string',
      default: '',
      description: '目标方块名（留空表示任意可挖方块）',
    },
    count: {
      type: 'number',
      default: 1,
      description: '期望连续挖掘的数量（1–16，默认 1）',
    },
    pickUpDrops: {
      type: 'boolean',
      default: true,
      description: '挖掘多块时是否顺路靠近拾取附近刚掉落的物品（默认 true）',
    },
    maxDistance: {
      type: 'number',
      default: 16,
      description: '搜索半径（格）',
    },
    reachDistance: {
      type: 'number',
      default: 3,
      description: '挖掘前需要靠近的距离（格）',
    },
    toolName: {
      type: 'string',
      default: '',
      description: '可选：挖掘前尝试装备的背包物品名',
    },
  },
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

async function readSocialContext(api, maxDistance) {
  if (typeof api.sense?.socialContext !== 'function') return null;
  try {
    return await api.sense.socialContext({ maxDistance });
  } catch {
    return null;
  }
}

function isPlayerMiningPos(social, pos) {
  if (!social || !Array.isArray(social.activePlayerMiningBlocks) || !pos) return false;
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);
  for (let i = 0; i < social.activePlayerMiningBlocks.length; i += 1) {
    const m = social.activePlayerMiningBlocks[i];
    if (!m || !Number.isFinite(m.x) || !Number.isFinite(m.y) || !Number.isFinite(m.z)) continue;
    if (Math.floor(m.x) === bx && Math.floor(m.y) === by && Math.floor(m.z) === bz) {
      return true;
    }
  }
  return false;
}

function isInsideDeathDropZone(social, pos) {
  if (!social || !Array.isArray(social.deathDropExclusionZones) || !pos) return false;
  for (let i = 0; i < social.deathDropExclusionZones.length; i += 1) {
    const z = social.deathDropExclusionZones[i];
    if (!z || !Number.isFinite(z.x) || !Number.isFinite(z.y) || !Number.isFinite(z.z)) continue;
    const radius = typeof z.radius === 'number' && Number.isFinite(z.radius) && z.radius > 0 ? z.radius : 6;
    if (dist3(pos, z) <= radius) return true;
  }
  return false;
}

function sectorKey(pos) {
  return `${Math.floor(pos.x / 12)},${Math.floor(pos.z / 12)}`;
}

const ROAM_BEARINGS = [[1, 0], [0, 1], [-1, 0], [0, -1], [0.707, 0.707], [-0.707, 0.707], [-0.707, -0.707], [0.707, -0.707]];
const MAX_ROAM_HOPS = 4;
async function safeStopMove(api) {
  if (!api.aborted && typeof api.actions?.stopMove === 'function') try { await api.actions.stopMove(); } catch {}
}
function normalizeDropApproachPosition(pos) {
  const f = pos.y - Math.floor(pos.y);
  return { x: pos.x, y: f > 0.01 && f < 0.9 ? Math.floor(pos.y) : pos.y, z: pos.z };
}

async function trySectorRoam(api, selfPos, visitedSectors, roamState) {
  if (!selfPos || typeof api.actions?.moveNear !== 'function') return { moved: false, pos: selfPos };
  visitedSectors.add(sectorKey(selfPos));
  const hopDist = 16 + (roamState.hops % 3) * 4;
  let chosenSpot = null, attemptedKey = null;
  for (let pass = 0; pass < 2 && !chosenSpot; pass += 1) {
    const dist = pass === 0 ? hopDist : 16;
    for (let i = 0; i < ROAM_BEARINGS.length; i += 1) {
      const idx = (roamState.bearing + i) % ROAM_BEARINGS.length, [dx, dz] = ROAM_BEARINGS[idx];
      const cand = { x: selfPos.x + dx * dist, y: selfPos.y, z: selfPos.z + dz * dist }, cKey = sectorKey(cand);
      if (pass === 0 && visitedSectors.has(cKey)) continue;
      let spot = cand;
      if (typeof api.sense?.findSafeSpot === 'function') {
        const sp = await api.sense.findSafeSpot({ around: cand, minRadius: 0, maxRadius: 6, avoidSelfRadius: 3, requireAirFeet: true, requireLineOfSight: false });
        if (api.aborted) return { moved: false, pos: selfPos };
        if (!sp?.found || !sp.position) continue;
        spot = sp.position;
      }
      const sKey = sectorKey(spot);
      if ((pass === 0 && visitedSectors.has(sKey)) || dist3(selfPos, spot) < 3) continue;
      chosenSpot = spot; attemptedKey = sKey; roamState.bearing = (idx + 1) % ROAM_BEARINGS.length; break;
    }
  }
  roamState.hops += 1;
  if (!chosenSpot) return { moved: false, pos: selfPos };
  visitedSectors.add(attemptedKey);
  let mv = null;
  try { mv = await api.actions.moveNear({ position: chosenSpot, distance: 2.0, timeoutMs: 8000, optional: true }); } catch { mv = null; }
  finally { await safeStopMove(api); }
  if (api.aborted) return { moved: false, pos: selfPos };
  let afterPos = selfPos;
  if (typeof api.sense?.vitals === 'function') try { const v = await api.sense.vitals(); if (v?.position) { afterPos = v.position; visitedSectors.add(sectorKey(afterPos)); } } catch {}
  const moveOk = (Boolean(mv) && mv.ok !== false && (!mv.outcome || mv.outcome === 'success')) || dist3(selfPos, afterPos) >= 2;
  if (moveOk && typeof api.actions?.noteProgress === 'function') try { await api.actions.noteProgress({ label: `mine_roam_${roamState.hops}` }); } catch {}
  return { moved: moveOk, pos: afterPos };
}

async function findSafeDrop(api, maxDistance, failedHandles, triedHandles, seenKeys) {
  let drop = null;
  try { drop = await api.sense.findEntity({ kind: 'item', maxDistance }); } catch { return null; }
  if (api.aborted || !drop || !drop.found || !drop.position) return null;
  const social = await readSocialContext(api, Math.max(12, maxDistance));
  if (api.aborted) return null;
  let selfPos = null;
  if (typeof api.sense?.vitals === 'function') try { selfPos = (await api.sense.vitals())?.position ?? null; } catch {}
  if (api.aborted) return null;
  const skip = (e, dk) => (e.handle && (failedHandles.has(e.handle) || triedHandles.has(e.handle))) || (!e.handle && dk && seenKeys.has(dk)) || isInsideDeathDropZone(social, e.position);
  const dk0 = `${Math.round(drop.position.x)},${Math.round(drop.position.y)},${Math.round(drop.position.z)}`;
  const drOk = !skip(drop, dk0);
  if (drOk && (!selfPos || Math.abs(drop.position.y - selfPos.y) <= 2 || typeof api.sense?.observe !== 'function')) {
    return { drop, key: dk0 };
  }
  if (typeof api.sense?.observe !== 'function') return drOk ? { drop, key: dk0 } : null;
  let obs = null;
  try { obs = await api.sense.observe({ radius: maxDistance, includeBlocks: false }); } catch { return drOk ? { drop, key: dk0 } : null; }
  if (api.aborted) return null;
  const refPos = obs?.vitals?.position ?? obs?.position ?? selfPos;
  const items = [];
  for (const e of Array.isArray(obs?.entities) ? obs.entities : []) {
    if (!e || e.category !== 'item' || !e.position) continue;
    const dk = `${Math.round(e.position.x)},${Math.round(e.position.y)},${Math.round(e.position.z)}`;
    if (skip(e, dk)) continue;
    const d = typeof e.distance === 'number' ? e.distance : (refPos ? dist3(refPos, e.position) : 0);
    if (d > maxDistance) continue;
    const dy = refPos ? Math.abs(e.position.y - refPos.y) : 0;
    items.push({ drop: e, key: dk, s: d + (dy > 2 ? 100 + dy * 4 : 0) });
  }
  items.sort((a, b) => a.s - b.s);
  return items.length > 0 ? { drop: items[0].drop, key: items[0].key } : (drOk ? { drop, key: dk0 } : null);
}

async function collectNearbyItemDrops(api, maxDistance, opts = {}) {
  if (typeof api.sense.findEntity !== 'function') return;
  const waitMs = typeof opts.waitMs === 'number' && opts.waitMs >= 0 ? opts.waitMs : 0;
  if (waitMs > 0) { await api.sleep(waitMs); if (api.aborted) return; }
  const maxItems = Math.min(16, Math.max(4, Math.floor(Number(opts.expectedCount) || 4)));
  const failedHandles = new Set(), triedHandles = new Set(), seenKeys = new Set();
  const checkStillPresent = async (handle) => {
    if (!handle) return { still: false, entity: null };
    if (typeof api.sense?.observe === 'function') {
      try {
        const post = await api.sense.observe({ radius: maxDistance, includeBlocks: false });
        if (api.aborted) return { still: false, entity: null };
        const ent = Array.isArray(post?.entities) ? post.entities.find((e) => e?.handle === handle) : null;
        return { still: Boolean(ent), entity: ent || null };
      } catch {}
    }
    if (typeof api.sense?.findEntity === 'function') {
      try {
        const fe = await api.sense.findEntity({ kind: 'item', maxDistance });
        if (api.aborted) return { still: false, entity: null };
        if (fe?.found && fe.handle === handle) return { still: true, entity: fe };
        return { still: false, entity: null };
      } catch {}
    }
    return { still: false, entity: null };
  };
  for (let i = 0; i < maxItems && !api.aborted; i += 1) {
    const found = await findSafeDrop(api, maxDistance, failedHandles, triedHandles, seenKeys);
    if (api.aborted || !found) return;
    const drop = found.drop;
    let moveRes = null;
    try {
      moveRes = await api.actions.moveNear({ position: normalizeDropApproachPosition(drop.position), distance: 0.5, verticalTolerance: 1.5, timeoutMs: 3000 });
    } catch {
      moveRes = null;
    } finally {
      await safeStopMove(api);
    }
    if (api.aborted) return;
    if (!moveRes || moveRes.ok === false || (moveRes.outcome && moveRes.outcome !== 'success')) {
      if (drop.handle) failedHandles.add(drop.handle);
      else if (found.key) seenKeys.add(found.key);
      continue;
    }
    await api.sleep(200);
    if (api.aborted) return;
    let check = await checkStillPresent(drop.handle);
    if (api.aborted) return;
    if (check.still) {
      try {
        await api.actions.moveNear({ position: normalizeDropApproachPosition(check.entity?.position ?? drop.position), distance: 0.35, verticalTolerance: 1.5, timeoutMs: 2500 });
      } catch {}
      finally {
        await safeStopMove(api);
      }
      if (api.aborted) return;
      await api.sleep(260);
      if (api.aborted) return;
      check = await checkStillPresent(drop.handle);
      if (api.aborted) return;
    }
    if (check.still) {
      if (drop.handle) failedHandles.add(drop.handle);
      else if (found.key) seenKeys.add(found.key);
      continue;
    }
    if (drop.handle) triedHandles.add(drop.handle);
    else if (found.key) seenKeys.add(found.key);
  }
}

const FOOTING_HALF_WIDTH = 0.3;
const FOOTING_EPS = 1e-6;

function posKey(pos) {
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
    return null;
  }
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function computeFootingPositions(selfPos) {
  if (
    !selfPos ||
    !Number.isFinite(selfPos.x) ||
    !Number.isFinite(selfPos.y) ||
    !Number.isFinite(selfPos.z)
  ) {
    return [];
  }
  const minX = Math.floor(selfPos.x - FOOTING_HALF_WIDTH + FOOTING_EPS);
  const maxX = Math.floor(selfPos.x + FOOTING_HALF_WIDTH - FOOTING_EPS);
  const minZ = Math.floor(selfPos.z - FOOTING_HALF_WIDTH + FOOTING_EPS);
  const maxZ = Math.floor(selfPos.z + FOOTING_HALF_WIDTH - FOOTING_EPS);
  const supportY = Math.floor(selfPos.y + 1e-5) - 1;
  const layers = [supportY];
  const frac = selfPos.y - Math.floor(selfPos.y);
  if (frac > 0.15) {
    layers.push(Math.floor(selfPos.y));
  }
  const out = [];
  for (let li = 0; li < layers.length; li += 1) {
    const y = layers[li];
    for (let x = minX; x <= maxX; x += 1) {
      for (let z = minZ; z <= maxZ; z += 1) {
        out.push({ x, y, z });
      }
    }
  }
  return out;
}

function isFootingPosition(selfPos, blockPos) {
  const key = posKey(blockPos);
  if (key === null) return false;
  const cells = computeFootingPositions(selfPos);
  for (let i = 0; i < cells.length; i += 1) {
    if (posKey(cells[i]) === key) return true;
  }
  return false;
}

const WOOD_ALIAS_RE = /^(trees?|woods?|logs?|timber|nearby_log|nearest_log|原木|木头|木材|树|树木|树干|树林|附近的树|附近原木)$/;
const CN_LOGS = { 金合欢原木:'acacia_log',金合欢:'acacia_log',金合欢木:'acacia_log',橡木原木:'oak_log',橡树原木:'oak_log',橡木:'oak_log',白桦原木:'birch_log',桦木原木:'birch_log',白桦:'birch_log',云杉原木:'spruce_log',松木原木:'spruce_log',云杉:'spruce_log',丛林原木:'jungle_log',深色橡木原木:'dark_oak_log',红树原木:'mangrove_log',樱花原木:'cherry_log',苍白橡木原木:'pale_oak_log' };
const COMMON_LOGS = 'oak birch spruce jungle acacia dark_oak mangrove cherry pale_oak'
  .split(' ')
  .map((s) => `${s}_log`)
  .concat(['crimson_stem', 'warped_stem']);

function expandBlockAliasList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = typeof rawList[i] === 'string' ? rawList[i].trim() : '';
    if (!item) continue;
    const low = item.toLowerCase();
    if (WOOD_ALIAS_RE.test(low)) {
      for (const l of COMMON_LOGS) if (!out.includes(l)) out.push(l);
    } else {
      const m = CN_LOGS[low] || (low.startsWith('minecraft:') ? low.slice(10) : item);
      if (!out.includes(m)) out.push(m);
    }
  }
  return out;
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const rawSingle =
    [p.blockName, p.blockType, p.targetName, p.targetKind, p.target, p.block, p.prefer, p.targetKeyword, p.name].find(
      (v) => typeof v === 'string' && v.trim() !== '',
    ) ?? '';
  const trimmedSingle = rawSingle.trim();
  const singleLow = trimmedSingle.toLowerCase();
  const singleIsWoodAlias = WOOD_ALIAS_RE.test(singleLow);
  const mappedSingle = CN_LOGS[singleLow] || (singleLow.startsWith('minecraft:') ? trimmedSingle.slice(10) : trimmedSingle);
  const rawArr = Array.isArray(p.blockNames)
    ? p.blockNames
    : Array.isArray(p.blockTypes)
      ? p.blockTypes
      : Array.isArray(p.prefer)
        ? p.prefer
        : [];
  const expandedArr = expandBlockAliasList(rawArr);
  const blockNames =
    expandedArr.length > 0 ? expandedArr : singleIsWoodAlias ? [...COMMON_LOGS] : [];
  const blockName = blockNames.length > 0 || singleIsWoodAlias ? '' : mappedSingle;
  const findTargetFilter =
    blockNames.length > 0 ? { blockNames } : { blockName: blockName === '' ? null : blockName };
  const requestedCount = clamp(Math.floor(Number(p.count ?? 1) || 1), 1, 32);
  const finishTree = p.finishTree !== false;
  const allowRoam = p.allowRoam !== false;
  const pickUpDrops = p.pickUpDrops !== false;
  const rawDist =
    typeof p.radius === 'number' && Number.isFinite(p.radius) && p.maxDistance === 16
      ? p.radius
      : p.maxDistance ?? p.radius ?? 16;
  const maxDistance = clamp(Number(rawDist), 1, 32);
  const reachDistance = clamp(Number(p.reachDistance ?? 3), 1, 4.5);
  const toolName = String(p.toolName ?? '').trim();

  const positions = [];
  const permanentExcludes = new Map();
  const failureBlacklist = new Map();
  const cycleMiningExcludes = new Map();
  const visitedSectors = new Set();
  const roamState = { hops: 0, bearing: 0 };
  let currentToolKey = toolName;
  let toolEquipped = false;
  let lastBlockName = blockName || null;
  let lastSuccessDigResult = null;
  let lastFailureDigResult = null;
  let lastFailureMoveResult = null;
  let lastFailureReason = null;
  let lastFailedBlock = null;
  let selfPosCache = null;
  let sawPlayerMiningYield = false;
  let miningYieldSkips = 0;

  const updateToolKey = (nextKey) => {
    const normalized = String(nextKey ?? '').trim();
    if (normalized !== '' && normalized !== currentToolKey) {
      currentToolKey = normalized;
      // 更换/升级工具后，先前因工具等级不足或可重试阻塞导致的局部黑名单允许重解
      for (const [k, entry] of failureBlacklist.entries()) {
        if (
          entry.toolKey !== currentToolKey &&
          entry.reason !== 'protected_player_structure' &&
          entry.reason !== 'protected_zone' &&
          entry.reason !== 'functional_anchor' &&
          entry.reason !== 'artificial_building'
        ) {
          failureBlacklist.delete(k);
        }
      }
    }
  };

  const buildExcludeList = (extraExcludes) => {
    const merged = new Map();
    for (const [k, pos] of permanentExcludes.entries()) {
      merged.set(k, pos);
    }
    for (const [k, entry] of failureBlacklist.entries()) {
      if (!merged.has(k)) merged.set(k, entry.pos);
    }
    if (extraExcludes) {
      for (const [k, pos] of extraExcludes.entries()) {
        if (!merged.has(k)) merged.set(k, pos);
      }
    }
    if (selfPosCache) {
      const cells = computeFootingPositions(selfPosCache);
      for (let j = 0; j < cells.length; j += 1) {
        const ck = posKey(cells[j]);
        if (ck && !merged.has(ck)) merged.set(ck, cells[j]);
      }
    }
    return Array.from(merged.values());
  };

  const abortOut = (blk) => ({ ok: false, reason: 'aborted', ...(requestedCount > 1 ? { minedCount: positions.length, requestedCount, positions } : {}), ...(blk ? { block: blk } : lastFailedBlock ? { block: lastFailedBlock } : {}) });
  const maxAttempts = requestedCount + 20;
  let attempts = 0;
  const isLogTarget = blockNames.some((n) => n.endsWith('_log') || n.endsWith('_stem') || n.endsWith('_wood')) || /^(.*_log|.*_stem|.*_wood|bamboo_block)$/.test(blockName.toLowerCase());
  const fellScannedTree = async (tree, sTree) => {
    const uniq = [], uSeen = new Set();
    for (const r of tree.logs) { const lp = { x: Math.floor(r.x), y: Math.floor(r.y), z: Math.floor(r.z) }, lk = posKey(lp); if (lk && !uSeen.has(lk)) { uSeen.add(lk); uniq.push(lp); } if (lk) permanentExcludes.set(lk, lp); }
    const bKeys = new Set((tree.basePositions ?? []).map(posKey).filter(Boolean)), minY = typeof tree.minY === 'number' ? tree.minY : Math.min(...uniq.map((l) => l.y));
    const treeStumps = bKeys.size > 0 && uniq.length > bKeys.size ? uniq.filter((l) => bKeys.has(posKey(l))).sort((a, b) => a.y - b.y) : [];
    const mainTreeLogs = treeStumps.length > 0
      ? [...uniq.filter((l) => !bKeys.has(posKey(l)) && l.y <= minY + 4).sort((a, b) => a.y - b.y), ...uniq.filter((l) => !bKeys.has(posKey(l)) && l.y > minY + 4).sort((a, b) => a.y - b.y)]
      : [...uniq].sort((a, b) => a.y - b.y);
    const scaff = [], dugTreeKeys = new Set(); let treeDug = 0, didSc = false;
    const gAnch = (tree.basePositions ?? [])[0] ?? uniq[0];
    const isTreeLeaf = (n) => { const s = typeof n === 'string' ? n.trim().toLowerCase() : ''; return Boolean(s) && (s.endsWith('_leaves') || s === 'azalea' || s === 'flowering_azalea' || s === 'mangrove_roots' || s === 'vine' || s === 'moss_carpet'); };
    const clearLeafCell = async (bp) => {
      if (api.aborted || typeof api.sense?.inspectBlock !== 'function') return false;
      try {
        const blk = await api.sense.inspectBlock({ position: bp });
        if (api.aborted || !blk?.found || !isTreeLeaf(blk.name)) return false;
        const dr = await api.actions.dig({ position: bp, blockName: blk.name, autoEquipTool: false });
        return Boolean(dr && dr.ok !== false && (!dr.outcome || dr.outcome === 'success'));
      } catch { return false; }
    };
    const isOffScaff = (vp, bp) => {
      if (!vp) return false;
      const fCells = computeFootingPositions(vp);
      if (bp && fCells.some((c) => posKey(c) === posKey(bp))) return false;
      if (scaff.some((q) => fCells.some((c) => posKey(c) === posKey(q)))) return false;
      return true;
    };
    const stepOffTreePos = async (bp, groundY) => {
      if (typeof api.sense?.vitals === 'function') {
        const vi = await api.sense.vitals();
        if (vi?.position) {
          selfPosCache = vi.position;
          if (isOffScaff(vi.position, bp)) return true;
        }
      }
      if (typeof api.sense?.findSafeSpot === 'function') {
        const sp = await api.sense.findSafeSpot({ around: bp, minRadius: 1.5, maxRadius: 4.0, avoidSelfRadius: 0.9, maxYDelta: 5, requireAirFeet: true });
        if (api.aborted) return false;
        if (sp?.found && sp.position) {
          await api.actions.moveNear({ position: sp.position, distance: 0.4, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 5000 });
          if (api.aborted) return false;
          const va = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null;
          if (va?.position) { selfPosCache = va.position; if (isOffScaff(va.position, bp)) return true; }
        }
      }
      const sy = typeof groundY === 'number' && Number.isFinite(groundY) ? Math.floor(groundY) : bp.y;
      const dirs = [[2, 0, 0.6], [0, 2, 0.6], [-2, 0, 0.6], [0, -2, 0.6], [1, 1, 0.3], [-1, 1, 0.3], [-1, -1, 0.3], [1, -1, 0.3], [1, 0, 0.15], [0, 1, 0.15], [-1, 0, 0.15], [0, -1, 0.15]];
      for (let di = 0; di < dirs.length && !api.aborted; di += 1) {
        const [dx, dz, dist] = dirs[di];
        await api.actions.moveNear({ position: { x: bp.x + dx + 0.5, y: sy, z: bp.z + dz + 0.5 }, distance: dist, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 4000 });
        if (api.aborted) return false;
        const va = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null;
        if (va?.position) {
          selfPosCache = va.position;
          if (isOffScaff(va.position, bp)) return true;
        }
      }
      if (typeof api.sense?.inspectBlock === 'function') {
        const vL = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null;
        const curY = vL?.position ? Math.floor(vL.position.y) : bp.y;
        for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
          if (api.aborted) return false;
          const c1 = await clearLeafCell({ x: bp.x + dx, y: curY + 1, z: bp.z + dz });
          const c2 = await clearLeafCell({ x: bp.x + dx, y: curY + 2, z: bp.z + dz });
          if (!c1 && !c2) continue;
          await api.actions.moveNear({ position: { x: bp.x + dx + 0.5, y: sy, z: bp.z + dz + 0.5 }, distance: 0.15, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 4000 });
          if (api.aborted) return false;
          const va = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null;
          if (va?.position) { selfPosCache = va.position; if (isOffScaff(va.position, bp)) return true; }
        }
      }
      return false;
    };
    const eyeReach = (pos, lp) => (pos ? Math.hypot(pos.x - (lp.x + 0.5), pos.y + 1.62 - (lp.y + 0.5), pos.z - (lp.z + 0.5)) : Infinity);
    const digTreeLog = async (lp) => {
      if (api.aborted || isPlayerMiningPos(sTree, lp)) return;
      let v0 = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null;
      if (v0?.position) selfPosCache = v0.position;
      if (v0?.position && computeFootingPositions(v0.position).some((c) => posKey(c) === posKey(lp))) {
        await stepOffTreePos(lp, minY);
        if (api.aborted) return;
        v0 = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : v0;
      }
      const fY0 = v0?.position ? Math.floor(v0.position.y) : minY, hD = v0?.position ? Math.hypot(v0.position.x - (lp.x + 0.5), v0.position.z - (lp.z + 0.5)) : Infinity;
      const highLog = lp.y - fY0 >= 3;
      const eD0 = eyeReach(v0?.position, lp);
      if (eD0 > 4.5 || (!didSc && highLog && hD > 1.8 && eD0 > 3.8)) {
        await api.actions.moveNear({ position: { x: lp.x + 0.5, y: lp.y > fY0 ? fY0 : lp.y, z: lp.z + 0.5 }, distance: highLog ? 1.2 : 1.8, verticalTolerance: 2, timeoutMs: 8000 });
        if (api.aborted) return;
        v0 = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : v0;
      }
      let fY = v0?.position ? Math.floor(v0.position.y) : fY0; let onS = false;
      if (eyeReach(v0?.position, lp) > 4.5 && lp.y - fY > 4) {
        const stmp = uniq.find((l) => bKeys.has(posKey(l)) && !dugTreeKeys.has(posKey(l)));
        if (stmp && v0?.position && fY <= stmp.y) {
          await clearLeafCell({ x: Math.floor(v0.position.x), y: fY + 2, z: Math.floor(v0.position.z) });
          await clearLeafCell({ x: stmp.x, y: stmp.y + 2, z: stmp.z });
          await clearLeafCell({ x: stmp.x, y: stmp.y + 3, z: stmp.z });
          if (api.aborted) return;
          await api.actions.moveNear({ position: { x: stmp.x + 0.5, y: stmp.y + 1, z: stmp.z + 0.5 }, distance: 0.55, verticalTolerance: 1.5, exactY: true, timeoutMs: 6000 });
          if (api.aborted) return;
          v0 = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : v0;
          fY = v0?.position ? Math.floor(v0.position.y) : fY;
        }
        if (eyeReach(v0?.position, lp) > 4.5 && lp.y - fY > 4 && typeof api.actions.pillarScaffold === 'function') {
          const pr = await api.actions.pillarScaffold({ count: Math.max(1, Math.min(3, Math.ceil(lp.y - (fY + 4)))), maxHeightDelta: 3, allowCheapFromInventory: true, clearLeaves: true });
          if (Array.isArray(pr?.placedPositions) && pr.placedPositions.length > 0) { didSc = true; onS = true; scaff.push(...pr.placedPositions); }
          if (!api.aborted && (!Array.isArray(pr?.placedPositions) || pr.placedPositions.length === 0) && (pr?.reason === 'ceiling_blocked' || !pr?.ok)) {
            const cands = [];
            const seenC = new Set();
            for (const anchor of [lp, gAnch]) {
              for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
                const cx = anchor.x + dx, cz = anchor.z + dz;
                const ck = `${cx},${fY},${cz}`;
                if (seenC.has(ck)) continue;
                seenC.add(ck);
                cands.push({ x: cx + 0.5, y: fY, z: cz + 0.5 });
              }
            }
            for (const spot of cands) {
              if (api.aborted) return;
              await clearLeafCell({ x: Math.floor(spot.x), y: fY + 2, z: Math.floor(spot.z) });
              const mvSpot = await api.actions.moveNear({ position: spot, distance: 0.7, verticalTolerance: 2, timeoutMs: 6000 });
              if (api.aborted) return;
              if (!mvSpot || mvSpot.ok === false || (mvSpot.outcome && mvSpot.outcome !== 'success')) continue;
              const va = (typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null) || v0;
              const ny = va?.position ? Math.floor(va.position.y) : fY;
              if (lp.y - ny <= 4) { onS = true; break; }
              const pr2 = await api.actions.pillarScaffold({ count: Math.max(1, Math.min(3, Math.ceil(lp.y - (ny + 4)))), maxHeightDelta: 3, allowCheapFromInventory: true, clearLeaves: true });
              if (Array.isArray(pr2?.placedPositions) && pr2.placedPositions.length > 0) { didSc = true; onS = true; scaff.push(...pr2.placedPositions); }
              if (api.aborted) return;
              if (pr2?.ok || (pr2?.heightGained ?? 0) > 0) break;
            }
          }
        }
      }
      if (!onS && v0?.position && eyeReach(v0.position, lp) > 4.5) await api.actions.moveNear({ position: { x: lp.x + 0.5, y: lp.y > fY + 1 ? fY : lp.y, z: lp.z + 0.5 }, distance: 1.2, verticalTolerance: 2, timeoutMs: 8000 });
      let dr = await api.actions.dig({ position: lp, blockName: tree.logName ?? (blockName || null), clearOccludingLeaves: true });
      if (api.aborted) return;
      if (!(dr && dr.ok !== false && (!dr.outcome || dr.outcome === 'success')) && (dr?.reason === 'footing_protected' || dr?.reason === 'footing_support')) {
        await stepOffTreePos(lp, minY);
        if (api.aborted) return;
        dr = await api.actions.dig({ position: lp, blockName: tree.logName ?? (blockName || null), clearOccludingLeaves: true });
        if (api.aborted) return;
      }
      if (dr && dr.ok !== false && (!dr.outcome || dr.outcome === 'success')) { dugTreeKeys.add(posKey(lp)); positions.push(lp); treeDug += 1; lastBlockName = tree.logName ?? lastBlockName; lastSuccessDigResult = dr; } else { lastFailureReason = dr?.reason || 'dig_failed'; lastFailureDigResult = dr; }
    };
    try {
      for (const lp of mainTreeLogs) {
        if (api.aborted) break;
        await digTreeLog(lp);
      }
    } finally {
      if (!api.aborted && (didSc || scaff.length > 0) && typeof api.actions.reclaimScaffolds === 'function') {
        try {
          let remRes = await api.actions.reclaimScaffolds({
            positions: scaff,
            includeActive: true,
            onlyOrigin: 'tree',
            maxDistance: 14,
          });
          let rem = Array.isArray(remRes?.remainingPositions) ? remRes.remainingPositions : [];
          for (let round = 0; round < 3 && !api.aborted && rem.length > 0; round += 1) {
            let topR = rem[0];
            for (const q of rem) if (q.y > topR.y) topR = q;
            const va = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null;
            if (api.aborted) break;
            const onRem = Boolean(va?.position && rem.some((p) => computeFootingPositions(va.position).some((c) => posKey(c) === posKey(p))));
            if (onRem) {
              await stepOffTreePos(topR, minY);
            } else if (va?.position && eyeReach(va.position, topR) > 4.5) {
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
            const nextRem = Array.isArray(remRes?.remainingPositions) ? remRes.remainingPositions : [];
            if ((remRes?.reclaimedCount ?? 0) === 0 && !onRem && nextRem.length === rem.length) break;
            rem = nextRem;
          }
        } catch {}
      }
    }
    if (!api.aborted && treeStumps.length > 0) {
      for (const sp of treeStumps) {
        if (api.aborted) break;
        await digTreeLog(sp);
      }
    }
    if (pickUpDrops && treeDug > 0 && !api.aborted && typeof api.sense?.findEntity === 'function') {
      const treeH = (typeof tree.maxY === 'number' ? tree.maxY : Math.max(...uniq.map((l) => l.y))) - minY;
      await collectNearbyItemDrops(api, 10, { waitMs: treeH >= 5 ? 550 : 480, expectedCount: treeDug + 2 });
      if (treeH >= 5 && !api.aborted) {
        await collectNearbyItemDrops(api, 10, { waitMs: 350, expectedCount: 6 });
      }
    }
    return treeDug;
  };
  if (finishTree && requestedCount >= 2 && isLogTarget && typeof api.sense?.scanNaturalTree === 'function') {
    while (positions.length < requestedCount && !api.aborted) {
      const sTree = await readSocialContext(api, Math.max(24, maxDistance)), scanArgs = { maxDistance: Math.min(24, maxDistance), excludePositions: buildExcludeList(null) };
      if (blockNames.length === 1) scanArgs.species = blockNames[0];
      else if (blockName && !singleIsWoodAlias) scanArgs.species = blockName;
      const tree = await api.sense.scanNaturalTree(scanArgs);
      if (api.aborted || !tree?.found || !Array.isArray(tree.logs) || tree.logs.length === 0) break;
      await fellScannedTree(tree, sTree);
    }
  }

  while (positions.length < requestedCount && attempts < maxAttempts) {
    attempts += 1;
    if (api.aborted) return abortOut();
    const socialCtx = await readSocialContext(api, Math.max(24, maxDistance));
    if (api.aborted) return abortOut();

    const miningExcludes = new Map(cycleMiningExcludes);
    if (socialCtx && Array.isArray(socialCtx.activePlayerMiningBlocks)) {
      for (let i = 0; i < socialCtx.activePlayerMiningBlocks.length; i += 1) {
        const m = socialCtx.activePlayerMiningBlocks[i];
        const mk = posKey(m);
        if (mk && !miningExcludes.has(mk)) {
          miningExcludes.set(mk, { x: Math.floor(m.x), y: Math.floor(m.y), z: Math.floor(m.z) });
        }
      }
    }

    const excludePositions = buildExcludeList(miningExcludes);
    const found = await api.sense.findBlock({
      ...findTargetFilter,
      maxDistance,
      excludeFooting: true,
      ...(excludePositions.length > 0 ? { excludePositions } : {}),
    });

    if (api.aborted) return abortOut();

    if (!found || found.found !== true || !found.position) {
      if (!sawPlayerMiningYield && miningExcludes.size > 0) {
        const baseExcludes = buildExcludeList(null);
        const probe = await api.sense.findBlock({
          ...findTargetFilter,
          maxDistance,
          excludeFooting: true,
          ...(baseExcludes.length > 0 ? { excludePositions: baseExcludes } : {}),
        });
        if (api.aborted) return abortOut();
        if (probe?.found === true && probe.position && isPlayerMiningPos(socialCtx, probe.position)) {
          sawPlayerMiningYield = true;
        }
      }

      if (sawPlayerMiningYield) {
        lastFailureReason = 'player_mining_yield';
        lastFailedBlock = null;
        lastFailureDigResult = null;
        lastFailureMoveResult = null;
        if (requestedCount === 1) {
          return {
            ok: false,
            outcome: 'failure',
            reason: 'player_mining_yield',
            blockName: blockName || null,
          };
        }
        break;
      }

      const terminalGuardReason =
        lastFailureReason === 'protected_player_structure' ||
        lastFailureReason === 'protected_zone' ||
        lastFailureReason === 'functional_anchor' ||
        lastFailureReason === 'artificial_building' ||
        lastFailureReason === 'insufficient_tool_tier' ||
        lastFailureReason === 'outcome_unknown';

      if (allowRoam && positions.length === 0 && !terminalGuardReason && roamState.hops < MAX_ROAM_HOPS && typeof api.sense?.vitals === 'function') {
        let roamSelfPos = null;
        try {
          const v = await api.sense.vitals();
          if (api.aborted) return abortOut();
          if (v?.position) {
            roamSelfPos = v.position;
            selfPosCache = v.position;
          }
        } catch {
          roamSelfPos = selfPosCache;
        }
        if (roamSelfPos) {
          const roamed = await trySectorRoam(api, roamSelfPos, visitedSectors, roamState);
          if (api.aborted) return abortOut();
          if (roamed.pos) selfPosCache = roamed.pos;
          failureBlacklist.clear();
          cycleMiningExcludes.clear();
          miningYieldSkips = 0;
          attempts = Math.max(0, attempts - 1);
          continue;
        }
      }

      const exhaustedReason = roamState.hops >= MAX_ROAM_HOPS ? 'resource_not_found_after_roam' : 'block_not_found';
      const failLastOut = (reason, blk) => ({
        ok: false,
        reason,
        block: blk,
        ...(typeof (lastFailureDigResult?.detail ?? lastFailureMoveResult?.detail) === 'string' &&
        (lastFailureDigResult?.detail ?? lastFailureMoveResult?.detail) !== ''
          ? { detail: lastFailureDigResult?.detail ?? lastFailureMoveResult?.detail }
          : {}),
        ...(lastFailureDigResult ? { digResult: lastFailureDigResult } : lastFailureMoveResult ? { move: lastFailureMoveResult } : {}),
      });
      if (requestedCount === 1) {
        if (lastFailureReason && lastFailedBlock && terminalGuardReason) return failLastOut(lastFailureReason, lastFailedBlock);
        if (roamState.hops >= MAX_ROAM_HOPS) {
          api.log(`外扩巡查 ${roamState.hops} 个扇区后仍未找到可挖方块：${blockName || '任意方块'}`);
          return { ok: false, outcome: 'failure', reason: 'resource_not_found_after_roam', blockName: blockName || null };
        }
        if (lastFailureReason && lastFailedBlock) return failLastOut(lastFailureReason, lastFailedBlock);
        api.log(`视野内未找到可挖方块：${blockName || '任意方块'}`);
        return { ok: false, reason: lastFailureReason || exhaustedReason, blockName: blockName || null };
      }
      lastFailureReason = lastFailureReason || exhaustedReason;
      break;
    }

    const foundKey = posKey(found.position);
    if (isPlayerMiningPos(socialCtx, found.position)) {
      sawPlayerMiningYield = true;
      miningYieldSkips += 1;
      if (foundKey) {
        cycleMiningExcludes.set(foundKey, found.position);
      }
      if (miningYieldSkips >= 6) {
        lastFailureReason = 'player_mining_yield';
        lastFailedBlock = null;
        lastFailureDigResult = null;
        lastFailureMoveResult = null;
        if (requestedCount === 1) {
          return {
            ok: false,
            outcome: 'failure',
            reason: 'player_mining_yield',
            blockName: blockName || null,
          };
        }
        break;
      }
      attempts = Math.max(0, attempts - 1);
      continue;
    }
    if (
      foundKey &&
      (permanentExcludes.has(foundKey) || failureBlacklist.has(foundKey))
    ) {
      if (requestedCount === 1 && lastFailureReason && lastFailedBlock) {
        return failLastOut(lastFailureReason, lastFailedBlock);
      }
      break;
    }

    const foundNameLower = String(found.name ?? '').trim().toLowerCase();
    const foundIsNaturalLog = !foundNameLower.startsWith('stripped_') && /_(log|stem)$/.test(foundNameLower);
    if (isLogTarget && foundIsNaturalLog && typeof api.sense?.scanNaturalTree === 'function') {
      const logTree = await api.sense.scanNaturalTree({ position: found.position, maxDy: 14 });
      if (api.aborted) return abortOut(found);
      if (logTree?.rejectedReason === 'player_building_protected' || logTree?.rejectedReason === 'not_natural_ground') {
        lastFailureReason = logTree.rejectedReason;
        lastFailedBlock = found;
        if (foundKey) permanentExcludes.set(foundKey, found.position);
        continue;
      }
      if (finishTree && requestedCount >= 2 && logTree?.found && logTree.isNatural && Array.isArray(logTree.logs) && logTree.logs.length > 0) {
        await fellScannedTree(logTree, socialCtx);
        roamState.hops = 0; sawPlayerMiningYield = false; miningYieldSkips = 0;
        continue;
      }
    }

    const distPre = typeof found.distance === 'number' ? found.distance : Infinity;
    if (
      typeof api.sense?.vitals === 'function' &&
      (!Number.isFinite(distPre) || distPre <= 3.0)
    ) {
      try {
        const vitals = await api.sense.vitals();
        if (api.aborted) return abortOut(found);
        if (vitals?.position) {
          selfPosCache = vitals.position;
        }
        if (vitals?.heldItem?.name) {
          updateToolKey(vitals.heldItem.name);
        }
      } catch {
        // 兼容未实现完整 vitals 的测试替身
      }
    }

    if (selfPosCache && isFootingPosition(selfPosCache, found.position)) {
      const cells = computeFootingPositions(selfPosCache);
      for (let j = 0; j < cells.length; j += 1) {
        const ck = posKey(cells[j]);
        if (ck) permanentExcludes.set(ck, cells[j]);
      }
      if (foundKey) {
        permanentExcludes.set(foundKey, found.position);
      }
      lastFailureReason = 'footing_protected';
      lastFailedBlock = found;
      lastFailureDigResult = null;
      lastFailureMoveResult = null;
      continue;
    }

    if (toolName !== '' && !toolEquipped) {
      toolEquipped = true;
      try {
        const eqRes = await api.actions.equip({ itemName: toolName, destination: 'hand' });
        if (eqRes && eqRes.ok !== false) updateToolKey(toolName);
      } catch (err) {
        api.log(`装备工具 ${toolName} 失败，继续尝试当前手持物品：${err && err.message ? err.message : String(err)}`);
      }
      if (api.aborted) return abortOut(found);
    }

    const dist = typeof found.distance === 'number' ? found.distance : Infinity;
    if (dist > reachDistance) {
      api.log(`靠近方块 ${found.name ?? blockName}（当前距离 ${dist.toFixed(1)} 格）`);
      let moveResult = null;
      try { moveResult = await api.actions.moveNear({ position: found.position, distance: reachDistance, timeoutMs: 10000 }); }
      finally { await safeStopMove(api); }
      if (api.aborted) return abortOut(found);
      const moveFailed = !moveResult || moveResult.ok === false || ['failure', 'timeout', 'invalidated', 'interrupted'].includes(moveResult.outcome);
      if (moveFailed) {
        const moveReason = moveResult?.reason || 'cannot_reach_block';
        const moveInterrupted = moveResult?.outcome === 'interrupted' || moveReason === 'interrupted' || moveReason === 'aborted';
        lastFailureReason = moveReason; lastFailedBlock = found; lastFailureMoveResult = moveResult; lastFailureDigResult = null;
        if (moveInterrupted || api.aborted) {
          if (requestedCount === 1) return failLastOut(moveReason, found);
          break;
        }
        if (['protected_player_structure', 'protected_zone', 'functional_anchor', 'artificial_building'].includes(moveReason)) {
          if (requestedCount === 1) return failLastOut(moveReason, found);
          if (foundKey) permanentExcludes.set(foundKey, found.position);
          continue;
        }
        if (foundKey) failureBlacklist.set(foundKey, { pos: found.position, reason: moveReason, toolKey: currentToolKey });
        continue;
      }
    }

    if (api.aborted) return abortOut(found);
    await api.actions.lookAt({ position: found.position });
    if (api.aborted) return abortOut(found);

    const digResult = await api.actions.dig({ position: found.position, blockName: found.name ?? (blockName || null) });
    if (digResult?.outcome === 'outcomeUnknown') {
      if (requestedCount === 1) return { ok: false, reason: 'outcome_unknown', ...(typeof digResult?.detail === 'string' && digResult.detail !== '' ? { detail: digResult.detail } : {}), block: found, digResult };
      lastFailureReason = 'outcome_unknown'; lastFailedBlock = found; lastFailureDigResult = digResult; lastFailureMoveResult = null; break;
    }

    const digFailed = !digResult || digResult.ok === false || ['failure', 'invalidated', 'timeout', 'interrupted'].includes(digResult.outcome);
    if (digFailed) {
      const reason = digResult?.reason || 'dig_failed';
      const digInterrupted = api.aborted || digResult?.outcome === 'interrupted' || reason === 'interrupted' || reason === 'aborted';
      lastFailureReason = reason; lastFailedBlock = found; lastFailureDigResult = digResult; lastFailureMoveResult = null;
      if (digInterrupted || ['insufficient_tool_tier', 'protected_player_structure', 'protected_zone', 'functional_anchor', 'artificial_building'].includes(reason)) {
        if (requestedCount === 1) return { ok: false, reason, ...(typeof digResult?.detail === 'string' && digResult.detail !== '' ? { detail: digResult.detail } : {}), block: found, digResult };
        break;
      }
      if (reason === 'footing_protected' || reason === 'footing_support') { if (foundKey) permanentExcludes.set(foundKey, found.position); }
      else if (foundKey) failureBlacklist.set(foundKey, { pos: found.position, reason, toolKey: currentToolKey });
      continue;
    }

    lastBlockName = found.name ?? (blockName || null);
    lastSuccessDigResult = digResult;
    positions.push(found.position);
    roamState.hops = 0; sawPlayerMiningYield = false; miningYieldSkips = 0;

    if (requestedCount === 1) {
      if (pickUpDrops && !api.aborted && typeof api.sense.findEntity === 'function') { await collectNearbyItemDrops(api, 6, { waitMs: 380, expectedCount: 3 }); }
      if (api.aborted) return { ok: false, reason: 'aborted', blockName: lastBlockName, position: found.position, digResult };
      api.log(`已挖掘方块 ${found.name ?? blockName}`);
      return { ok: true, reason: 'mined', blockName: lastBlockName, position: found.position, digResult };
    }
    await api.sleep(80);
  }

  if (isLogTarget && !api.aborted && typeof api.actions?.reclaimScaffolds === 'function') {
    try {
      const vEnd = typeof api.sense?.vitals === 'function' ? await api.sense.vitals() : null;
      if (!api.aborted && (vEnd?.pendingTreeScaffolds ?? 0) > 0) {
        const rLeft = await api.actions.reclaimScaffolds({ positions: [], includeActive: true, onlyOrigin: 'tree', maxDistance: 14 });
        if (!api.aborted && Array.isArray(rLeft?.remainingPositions) && rLeft.remainingPositions.length > 0) {
          let topL = rLeft.remainingPositions[0];
          for (const q of rLeft.remainingPositions) if (q.y > topL.y) topL = q;
          await api.actions.moveNear({ position: { x: topL.x + 0.5, y: topL.y, z: topL.z + 0.5 }, distance: 2.5, verticalTolerance: 3, maxDropDown: 5, timeoutMs: 5000 }).catch(() => {});
          if (!api.aborted) {
            await api.actions.reclaimScaffolds({ positions: rLeft.remainingPositions, includeActive: true, onlyOrigin: 'tree', maxDistance: 14 });
          }
        }
      }
    } catch {}
  }

  if (pickUpDrops && positions.length > 0 && !api.aborted) await collectNearbyItemDrops(api, 6, { waitMs: 350, expectedCount: Math.max(4, positions.length) });
  if (api.aborted) return abortOut();
  if (positions.length === 0) {
    return {
      ok: false, reason: lastFailureReason || 'block_not_found', blockName: blockName || null,
      ...(typeof (lastFailureDigResult?.detail ?? lastFailureMoveResult?.detail) === 'string' &&
      (lastFailureDigResult?.detail ?? lastFailureMoveResult?.detail) !== ''
        ? { detail: lastFailureDigResult?.detail ?? lastFailureMoveResult?.detail }
        : {}),
      minedCount: 0, requestedCount, positions,
      ...(lastFailedBlock ? { block: lastFailedBlock } : {}),
      ...(lastFailureDigResult ? { digResult: lastFailureDigResult } : {}),
    };
  }
  api.log(`已连续挖掘 ${positions.length}/${requestedCount} 块 ${lastBlockName ?? '方块'}`);
  return {
    ok: true, outcome: 'success', reason: 'mined', status: positions.length >= requestedCount ? 'completed' : 'partial',
    blockName: lastBlockName, position: positions[positions.length - 1], positions,
    minedCount: positions.length, requestedCount, digResult: lastSuccessDigResult,
    ...(positions.length < requestedCount && lastFailureReason ? { lastFailureReason } : {}),
  };
}
