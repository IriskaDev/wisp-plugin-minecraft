export const meta = {
  name: 'fish',
  description: '在河边/湖边岸上使用钓鱼竿抛竿钓鱼（支持按条数或时长持续垂钓，自动找岸边安全干地与开阔水面，缺鱼竿且背包有线与木棍时可自动合成）。',
  params: {
    count: {
      type: 'number',
      default: 3,
      description: '目标垂钓收获次数（1–32，默认 3）',
    },
    maxDurationSec: {
      type: 'number',
      default: 180,
      description: '最长垂钓时长（秒，15–600，默认 180）',
    },
    position: {
      type: 'object',
      description: '可选：指定目标水面或岸边坐标 { x, y, z }；留空自动搜索附近开阔水面',
    },
    searchRadius: {
      type: 'number',
      default: 24,
      description: '自动搜索附近河湖水面的半径（格，6–32，默认 24）',
    },
    autoCraftRod: {
      type: 'boolean',
      default: true,
      description: '缺少钓鱼竿且背包有线(>=2)与木棍/木板时是否自动合成（默认 true）',
    },
    stayInPlace: {
      type: 'boolean',
      default: false,
      description: '是否强制留在当前站位抛竿（默认 false；即使为 false，只要当前站位如钓台/高岸已在河湖合理抛竿范围内也会原地直接抛竿，仅当距离过远或抛竿受阻落岸时才自动下岸）',
    },
  },
};

function isOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

function normName(raw) {
  if (typeof raw !== 'string') return '';
  const t = raw.trim().toLowerCase();
  return t.startsWith('minecraft:') ? t.slice('minecraft:'.length) : t;
}

function parsePos(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function horizDist(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function canCastFromCurrentSpot(selfPos, inWater, waterPos) {
  if (!selfPos || inWater || !waterPos) return false;
  const hDist = Math.hypot(waterPos.x + 0.5 - selfPos.x, waterPos.z + 0.5 - selfPos.z);
  const dyDrop = selfPos.y - waterPos.y;
  return hDist >= 1.4 && hDist <= 9.0 && dyDrop >= -1.5 && dyDrop <= 7.5;
}

async function findShoreNearWater(api, waterPos) {
  if (typeof api.sense.findSafeSpot !== 'function' || !waterPos) return null;
  const sp = await api.sense.findSafeSpot({
    around: { x: waterPos.x, y: waterPos.y + 1, z: waterPos.z },
    minRadius: 1.4,
    maxRadius: 4.5,
    avoidSelfRadius: 0,
    requireDryLand: true,
    requireAirFeet: true,
  }).catch(() => null);
  return sp?.found && sp.position ? sp.position : null;
}

async function readInvMap(api) {
  if (typeof api.sense.inventory !== 'function') {
    return { readable: false, emptySlots: 1, counts: new Map() };
  }
  const snap = await api.sense.inventory({}).catch(() => null);
  if (!snap || snap.readable === false) {
    return { readable: false, emptySlots: 1, counts: new Map() };
  }
  const counts = new Map();
  for (const it of Array.isArray(snap.items) ? snap.items : []) {
    if (!it || typeof it.name !== 'string') continue;
    const n = normName(it.name);
    const c = Number(it.count) || 0;
    if (n && c > 0) counts.set(n, (counts.get(n) || 0) + c);
  }
  const emptySlots = typeof snap.emptySlots === 'number' && Number.isFinite(snap.emptySlots) ? snap.emptySlots : 1;
  return { readable: true, emptySlots, counts };
}

async function ensureFishingRod(api, autoCraftRod) {
  const inv = await readInvMap(api);
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  if (inv.readable && (inv.counts.get('fishing_rod') || 0) > 0) {
    return { ok: true, crafted: false, emptySlots: inv.emptySlots };
  }
  if (!autoCraftRod || typeof api.actions.craft !== 'function') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'no_fishing_rod',
      detail: '背包里没有钓鱼竿（fishing_rod），需要 3 根木棍与 2 根线在工作台合成',
    };
  }
  const strings = inv.counts.get('string') || 0;
  if (inv.readable && strings < 2) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'no_fishing_rod',
      detail: `背包里没有钓鱼竿，且线不足（当前 string=${strings}，合成钓鱼竿需要 2 根线和 3 根木棍）`,
    };
  }
  let cr = await api.actions.craft({ itemName: 'fishing_rod', count: 1, autoExpandBase: true });
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  if (!isOk(cr) && cr?.reason === 'needs_crafting_table' && typeof api.sense.findUtilityBlock === 'function') {
    const tbl = await api.sense.findUtilityBlock({ kind: 'crafting_table', maxDistance: 24 }).catch(() => null);
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    if (tbl?.found && tbl.position && typeof api.actions.moveNear === 'function') {
      await api.actions.moveNear({ position: tbl.position, distance: 2.5, timeoutMs: 7000 });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
      cr = await api.actions.craft({ itemName: 'fishing_rod', count: 1, autoExpandBase: true, tablePos: tbl.position });
    }
  }
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  if (isOk(cr)) {
    const after = await readInvMap(api);
    return { ok: true, crafted: true, emptySlots: after.emptySlots };
  }
  return {
    ok: false,
    outcome: 'failure',
    reason: cr?.reason || 'no_fishing_rod',
    detail: cr?.detail || '缺少钓鱼竿且未能自动合成（需 3 木棍 + 2 线 + 工作台）',
  };
}

async function resolveFishingSpot(api, explicitPos, searchRadius, stayInPlace) {
  const v = await api.sense.vitals?.();
  const selfPos = v?.position ?? null;
  const inWater = Boolean(v?.inWater);
  if (!selfPos) return { ok: false, reason: 'self_position_unavailable' };

  let waterCandidates = [];
  if (explicitPos) {
    waterCandidates.push(explicitPos);
  }
  if (waterCandidates.length === 0 && typeof api.sense.findBlock === 'function') {
    // 第一轮优先搜寻四周开阔且不贴耕地的河湖水面（向下放宽到 -8 格，避免钓亭/高岸漏掉脚下河水）
    const openExclude = [];
    for (let probe = 0; probe < 8; probe += 1) {
      if (api.aborted) return { ok: false, reason: 'aborted' };
      const found = await api.sense.findBlock({
        blockNames: ['water'],
        maxDistance: searchRadius,
        minDy: -8,
        maxDy: 3,
        includeNonDiggable: true,
        requireOpenTop: true,
        minWaterNeighbors: 2,
        avoidFarmlandAdjacent: true,
        ...(openExclude.length > 0 ? { excludePositions: openExclude } : {}),
      }).catch(() => null);
      if (!found?.found || !found.position) break;
      const wp = parsePos(found.position);
      if (!wp) break;
      waterCandidates.push(wp);
      openExclude.push(wp);
    }
    // 第二轮兜底：若附近没有开阔河湖，再回退搜寻普通露天水面
    if (waterCandidates.length === 0) {
      const excludePositions = [];
      for (let probe = 0; probe < 6; probe += 1) {
        if (api.aborted) return { ok: false, reason: 'aborted' };
        const found = await api.sense.findBlock({
          blockNames: ['water'],
          maxDistance: searchRadius,
          minDy: -8,
          maxDy: 3,
          includeNonDiggable: true,
          requireOpenTop: true,
          ...(excludePositions.length > 0 ? { excludePositions } : {}),
        }).catch(() => null);
        if (!found?.found || !found.position) break;
        const wp = parsePos(found.position);
        if (!wp) break;
        waterCandidates.push(wp);
        excludePositions.push(wp);
      }
    }
    waterCandidates.sort((a, b) => {
      const score = (w) => {
        const h = Math.hypot(w.x + 0.5 - selfPos.x, w.z + 0.5 - selfPos.z);
        const drop = Math.max(0, selfPos.y - w.y);
        const idealH = drop >= 2 ? 4.5 : 3.4;
        const nearBankPenalty = drop >= 2 && h < 2.4 ? 3.5 : 0;
        return Math.abs(h - idealH) * 0.9 + Math.abs(w.y - selfPos.y) * 0.35 + nearBankPenalty;
      };
      return score(a) - score(b);
    });
  }
  if (waterCandidates.length === 0) {
    return {
      ok: false,
      reason: 'no_water_nearby',
      detail: `附近 ${searchRadius} 格内未找到可供垂钓的水面`,
    };
  }

  for (const w of waterCandidates.slice(0, 12)) {
    if (api.aborted) return { ok: false, reason: 'aborted' };
    if (canCastFromCurrentSpot(selfPos, inWater, w)) {
      return { ok: true, waterPos: w, shorePos: null, castFromHere: true };
    }
  }
  if (stayInPlace) {
    return {
      ok: false,
      reason: 'no_water_in_cast_range',
      detail: '当前站位可抛竿范围内没有开阔水面，请靠近水面或改用默认自动找岸位',
    };
  }

  for (const w of waterCandidates.slice(0, 12)) {
    if (api.aborted) return { ok: false, reason: 'aborted' };
    const shorePos = await findShoreNearWater(api, w);
    if (shorePos !== null || horizDist(selfPos, w) <= 9.0) {
      return { ok: true, waterPos: w, shorePos, castFromHere: false };
    }
  }
  return { ok: true, waterPos: waterCandidates[0], shorePos: null, castFromHere: false };
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.castFishing !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'cast_fishing_unavailable', detail: '当前环境不支持钓鱼原语' };
  }

  const targetCount = Math.max(1, Math.min(32, Math.floor(Number(p.count ?? p.targetCount ?? 3) || 3)));
  const maxDurationMs = Math.max(15_000, Math.min(600_000, Math.floor((Number(p.maxDurationSec ?? 180) || 180) * 1000)));
  const searchRadius = Math.max(6, Math.min(32, Math.floor(Number(p.searchRadius ?? 24) || 24)));
  const autoCraftRod = p.autoCraftRod !== false;
  const stayInPlace = p.stayInPlace === true;
  const explicitPos = parsePos(p.position ?? (p.x !== undefined ? p : null));

  const rodCheck = await ensureFishingRod(api, autoCraftRod);
  if (!rodCheck.ok) return rodCheck;

  const spot = await resolveFishingSpot(api, explicitPos, searchRadius, stayInPlace);
  if (!spot.ok) {
    return {
      ok: false,
      outcome: spot.reason === 'aborted' ? 'aborted' : 'failure',
      reason: spot.reason,
      ...(spot.detail ? { detail: spot.detail } : {}),
    };
  }

  const { waterPos } = spot;
  let castFromHere = spot.castFromHere === true;
  let curShorePos = spot.shorePos ?? null;
  let relocatedToShore = false;
  const vStart = await api.sense.vitals?.();
  const startPos = vStart?.position ?? null;
  const homeStandPos = startPos ? { x: startPos.x, y: startPos.y, z: startPos.z } : null;
  const alreadyInGoodPos = castFromHere || canCastFromCurrentSpot(startPos, Boolean(vStart?.inWater), waterPos);
  if (!alreadyInGoodPos && !stayInPlace && typeof api.actions.moveNear === 'function') {
    const moveTarget = curShorePos ?? { x: waterPos.x + 0.5, y: waterPos.y + 1, z: waterPos.z + 0.5 };
    const mv = await api.actions.moveNear({
      position: moveTarget,
      distance: curShorePos ? 1.2 : 3.2,
      verticalTolerance: 2.5,
      requireDryLand: true,
      timeoutMs: 12_000,
    });
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    if (!isOk(mv)) {
      const vNow = await api.sense.vitals?.();
      if (!vNow?.position || dist3(vNow.position, waterPos) > 6.5) {
        return {
          ok: false,
          outcome: 'failure',
          reason: mv?.reason || 'cannot_reach_water_shore',
          detail: `未能走到 (${waterPos.x},${waterPos.y},${waterPos.z}) 附近的岸边干地`,
          waterPosition: waterPos,
        };
      }
    }
  }

  const startedAt = Date.now();
  const deadline = startedAt + maxDurationMs;
  const caughtTotals = new Map();
  let catchesCount = 0;
  let castsAttempted = 0;
  let consecutiveTimeouts = 0;
  let lastReason = '';
  let lastDetail = '';

  while (catchesCount < targetCount && Date.now() < deadline && !api.aborted) {
    const invNow = await readInvMap(api);
    if (api.aborted) break;
    if (invNow.readable && invNow.emptySlots <= 0) {
      lastReason = 'inventory_full';
      lastDetail = '背包已满，先停竿回去放东西再继续钓';
      break;
    }
    if (invNow.readable && (invNow.counts.get('fishing_rod') || 0) <= 0) {
      const reRod = await ensureFishingRod(api, autoCraftRod);
      if (!reRod.ok) {
        lastReason = 'no_fishing_rod';
        lastDetail = '钓鱼竿已耗尽且背包没有备用钓鱼竿';
        break;
      }
    }

    const remainingMs = Math.max(4_000, Math.min(45_000, deadline - Date.now()));
    castsAttempted += 1;
    const castRes = await api.actions.castFishing({
      position: waterPos,
      radius: 10,
      timeoutMs: remainingMs,
    });
    if (api.aborted || castRes?.outcome === 'interrupted') {
      return {
        ok: false,
        outcome: 'aborted',
        reason: castRes?.reason || 'aborted',
        catchesCount,
        castsAttempted,
        caughtItems: Object.fromEntries(caughtTotals.entries()),
        waterPosition: waterPos,
      };
    }

    if (isOk(castRes)) {
      consecutiveTimeouts = 0;
      catchesCount += 1;
      const payload = castRes.output && typeof castRes.output === 'object' ? castRes.output : castRes;
      const items = Array.isArray(payload.caught) ? payload.caught : [];
      for (const it of items) {
        if (!it || typeof it.itemName !== 'string') continue;
        const c = Number(it.count) || 0;
        if (c > 0) caughtTotals.set(it.itemName, (caughtTotals.get(it.itemName) || 0) + c);
      }
      if (payload.needsDropPickup && typeof api.sense.findEntity === 'function' && typeof api.actions.moveNear === 'function') {
        const drop = await api.sense.findEntity({ kind: 'item', maxDistance: 4.5 }).catch(() => null);
        if (!api.aborted && drop?.found && drop.position) {
          await api.actions.moveNear({
            position: drop.position,
            distance: 0.7,
            requireDryLand: true,
            timeoutMs: 3000,
          }).catch(() => {});
          const returnSpot = curShorePos ?? (castFromHere ? homeStandPos : null);
          if (returnSpot && !api.aborted) {
            await api.actions.moveNear({
              position: returnSpot,
              distance: 1.2,
              requireDryLand: true,
              timeoutMs: 3000,
            }).catch(() => {});
          }
        }
      }
      if (typeof api.actions.noteProgress === 'function' && !api.aborted) {
        await api.actions.noteProgress({ label: `fish:${catchesCount}/${targetCount}` }).catch(() => {});
      }
      if (catchesCount < targetCount && !api.aborted) {
        await api.sleep(350);
      }
      continue;
    }

    lastReason = castRes?.reason || 'fishing_failed';
    lastDetail = castRes?.detail || castRes?.output?.detail || '';
    if (lastReason === 'fishing_bite_timeout') {
      consecutiveTimeouts += 1;
      if (consecutiveTimeouts >= 3) break;
      if (typeof api.actions.noteProgress === 'function' && !api.aborted) {
        await api.actions.noteProgress({ label: `fish:retry_${consecutiveTimeouts}` }).catch(() => {});
      }
      continue;
    }
    if (
      lastReason === 'bobber_missed_water' &&
      castFromHere &&
      !stayInPlace &&
      !relocatedToShore &&
      typeof api.actions.moveNear === 'function'
    ) {
      const fallbackShore = await findShoreNearWater(api, waterPos);
      if (api.aborted) break;
      const moveTarget = fallbackShore ?? { x: waterPos.x + 0.5, y: waterPos.y + 1, z: waterPos.z + 0.5 };
      const mv = await api.actions.moveNear({
        position: moveTarget,
        distance: fallbackShore ? 1.2 : 3.2,
        verticalTolerance: 2.5,
        requireDryLand: true,
        timeoutMs: 12_000,
      });
      if (api.aborted) break;
      const vNow = await api.sense.vitals?.();
      if (isOk(mv) || (vNow?.position && dist3(vNow.position, waterPos) <= 6.5)) {
        curShorePos = fallbackShore;
        castFromHere = false;
        relocatedToShore = true;
        if (typeof api.actions.noteProgress === 'function' && !api.aborted) {
          await api.actions.noteProgress({ label: 'fish:relocate_shore' }).catch(() => {});
        }
        continue;
      }
    }
    break;
  }

  const caughtItems = Object.fromEntries(caughtTotals.entries());
  const ok = catchesCount > 0;
  return {
    ok,
    outcome: ok ? 'success' : 'failure',
    status: catchesCount >= targetCount ? 'completed' : catchesCount > 0 ? 'partial' : 'failed',
    catchesCount,
    targetCount,
    castsAttempted,
    caughtItems,
    waterPosition: waterPos,
    ...(rodCheck.crafted ? { craftedRod: true } : {}),
    ...(!ok || catchesCount < targetCount ? { ...(lastReason ? { reason: lastReason } : {}), ...(lastDetail ? { detail: lastDetail } : {}) } : {}),
  };
}
