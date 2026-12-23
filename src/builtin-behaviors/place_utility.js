export const meta = {
  name: 'place_utility',
  description: '在指定位置或安全落脚点放置工作台、熔炉、箱子、火把等功能方块。',
  params: {
    itemName: {
      type: 'string',
      description: '待放置的功能方块物品名（默认 crafting_table；兼容 item / type / kind / utility / block 别名）',
    },
    position: {
      type: 'object',
      description: '可选：目标放置方块坐标 { x, y, z }；缺省时自动寻找附近安全位置',
    },
    facing: {
      type: 'string',
      description: '可选：显式指定朝向 north|south|east|west|up|down；箱/炉/工作台朝向开放站位侧，床的 position 为床尾、facing 指向床头(枕头)且贴墙时会自动把枕头靠墙、床尾朝向室内',
    },
    keepExactFacing: {
      type: 'boolean',
      default: false,
      description: '可选：放床时设为 true 可禁用贴墙自动校正床头朝向，严格按原 position 与 facing 放置',
    },
    maxWalkDistance: {
      type: 'number',
      default: 16,
      description: '最大允许走近距离（格）',
    },
    reuseExisting: {
      type: 'boolean',
      default: true,
      description: '默认 true：未指定坐标且近邻或固定基地已有同类可用设施时直接复用',
    },
    forcePlace: {
      type: 'boolean',
      default: false,
      description: '设为 true 时跳过复用检查，强制新放设施',
    },
    recordBaseWorkshop: {
      type: 'boolean',
      default: false,
      description: '设为 true 时将该设施登记到当前世界 L2 固定基地工坊',
    },
    baseName: {
      type: 'string',
      description: '可选：固定基地工坊名称（如 primary）',
    },
    center: {
      type: 'object',
      description: '可选：基地工坊中心坐标 { x, y, z }',
    },
    utilities: {
      type: 'array',
      description: '可选：额外并入基地工坊锚点的 { kind, position } 列表',
    },
    pinned: {
      type: 'boolean',
      description: '可选：是否置顶主基地工坊记录',
    },
  },
};

function isActionOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

const UTILITY_CN_ALIASES = {
  '工作台': 'crafting_table',
  '合成台': 'crafting_table',
  '熔炉': 'furnace',
  '高炉': 'blast_furnace',
  '烟熏炉': 'smoker',
  '箱子': 'chest',
  '木桶': 'barrel',
  '床': 'bed',
  '火把': 'torch',
};

function normName(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (UTILITY_CN_ALIASES[trimmed]) return UTILITY_CN_ALIASES[trimmed];
  const t = trimmed.toLowerCase();
  return t.startsWith('minecraft:') ? t.slice('minecraft:'.length) : t;
}

function resolveRequestedUtilityItem(params) {
  if (!params || typeof params !== 'object') return 'crafting_table';
  for (const raw of [
    params.itemName,
    params.item,
    params.type,
    params.kind,
    params.utility,
    params.block,
    params.blockName,
    params.name,
  ]) {
    const cleaned = normName(raw);
    if (cleaned) return cleaned;
  }
  return 'crafting_table';
}

const DIRECTIONAL_UTILITY_NAMES = new Set([
  'furnace',
  'blast_furnace',
  'smoker',
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'stonecutter',
  'lectern',
  'loom',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
]);

function parseUtilityFacing(raw) {
  if (typeof raw !== 'string') return '';
  const n = raw.trim().toLowerCase();
  if (n === 'north' || n === 'south' || n === 'east' || n === 'west' || n === 'up' || n === 'down') {
    return n;
  }
  return '';
}

const BED_CARDINAL_VECS = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};
const BED_OPPOSITE_FACING = {
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
};
const BED_PERP_VECS = {
  north: [[1, 0], [-1, 0]],
  south: [[1, 0], [-1, 0]],
  east: [[0, 1], [0, -1]],
  west: [[0, 1], [0, -1]],
};
const BED_AIR_COVER = new Set([
  'air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass',
  'fern', 'large_fern', 'dead_bush', 'snow', 'dandelion', 'poppy',
  'short_dry_grass', 'tall_dry_grass', 'leaf_litter', 'wildflowers', 'pink_petals',
]);
const NON_WALL_FURNITURE = new Set([
  'chest', 'trapped_chest', 'barrel', 'ender_chest', 'crafting_table',
  'furnace', 'blast_furnace', 'smoker', 'lectern', 'loom', 'stonecutter',
  'grindstone', 'cartography_table', 'smithing_table', 'anvil', 'chipped_anvil',
  'damaged_anvil', 'composter', 'cauldron', 'enchanting_table', 'brewing_stand',
]);

function isBedItemName(raw) {
  const n = normName(raw);
  return n === 'bed' || n.endsWith('_bed');
}

function overlapsBedCell(sp, bp) {
  return Boolean(sp && bp) &&
    sp.x - 0.35 < bp.x + 1 && sp.x + 0.35 > bp.x &&
    sp.y < bp.y + 1 && sp.y + 1.8 > bp.y &&
    sp.z - 0.35 < bp.z + 1 && sp.z + 0.35 > bp.z;
}

async function resolveSmartBedPlacement(api, pos, explicitFacing, botPos, keepExactFacing) {
  const fallbackFacing = inferAutoUtilityFacing(explicitFacing, 'bed', botPos, pos);
  const expDir = BED_CARDINAL_VECS[explicitFacing] ? explicitFacing : '';
  if (keepExactFacing || typeof api.sense.inspectBlock !== 'function') {
    const vec = BED_CARDINAL_VECS[fallbackFacing];
    return {
      position: pos,
      facing: fallbackFacing,
      headPosition: vec ? { x: pos.x + vec[0], y: pos.y, z: pos.z + vec[1] } : null,
      autoAligned: false,
    };
  }
  const cache = new Map();
  let anyFound = false;
  const probe = async (x, y, z) => {
    const k = `${x},${y},${z}`;
    if (cache.has(k)) return cache.get(k);
    if (api.aborted) return null;
    try {
      const r = await api.sense.inspectBlock({ position: { x, y, z } });
      if (r?.found) anyFound = true;
      cache.set(k, r ?? null);
      return r ?? null;
    } catch {
      cache.set(k, null);
      return null;
    }
  };
  const isAirLike = (blk) => {
    if (!blk || blk.found !== true) return false;
    const bn = normName(blk.name);
    return blk.boundingBox === 'empty' || BED_AIR_COVER.has(bn);
  };
  const isSolidFloor = (blk) => Boolean(blk && blk.found === true && blk.boundingBox === 'block');
  const isSolidWallBlock = (blk) => {
    if (!blk || blk.found !== true || blk.boundingBox !== 'block') return false;
    const bn = normName(blk.name);
    if (!bn || isBedItemName(bn) || NON_WALL_FURNITURE.has(bn)) return false;
    if (
      bn.endsWith('_door') ||
      bn.endsWith('_trapdoor') ||
      bn.endsWith('_fence_gate') ||
      bn.endsWith('_carpet') ||
      bn.endsWith('_slab') ||
      bn.endsWith('_stairs') ||
      bn.endsWith('_fence')
    ) {
      return false;
    }
    return true;
  };
  // 仅识别 >=2 格高的真实墙面，房间中央自由放床或床边 1 格矮家具不受限
  const isTallWallAt = async (x, y, z) =>
    isSolidWallBlock(await probe(x, y, z)) && isSolidWallBlock(await probe(x, y + 1, z));
  const isFreeBedCell = async (x, y, z) =>
    isAirLike(await probe(x, y, z)) && isSolidFloor(await probe(x, y - 1, z));

  const posFree = await isFreeBedCell(pos.x, pos.y, pos.z);
  if (!anyFound || !posFree) {
    const vec = BED_CARDINAL_VECS[fallbackFacing];
    return {
      position: pos,
      facing: fallbackFacing,
      headPosition: vec ? { x: pos.x + vec[0], y: pos.y, z: pos.z + vec[1] } : null,
      autoAligned: false,
    };
  }

  if (expDir) {
    const [dx, dz] = BED_CARDINAL_VECS[expDir];
    const opp = BED_OPPOSITE_FACING[expDir];
    // 1) 调用方把靠墙坐标当床头格且 facing 指向墙体（如贴东墙传 facing="east"）：后退 1 格作床尾，枕头正好落在原 pos 贴墙
    if ((await isTallWallAt(pos.x + dx, pos.y, pos.z + dz)) && (await isFreeBedCell(pos.x - dx, pos.y, pos.z - dz))) {
      return {
        position: { x: pos.x - dx, y: pos.y, z: pos.z - dz },
        facing: expDir,
        headPosition: pos,
        autoAligned: true,
      };
    }
    // 2) 调用方把床尾贴墙且 facing 背墙朝向室内空地（如贴东墙传 facing="west"）：占用相同两格但反转为床尾在室内、枕头贴墙
    if (
      (await isTallWallAt(pos.x - dx, pos.y, pos.z - dz)) &&
      (await isFreeBedCell(pos.x + dx, pos.y, pos.z + dz)) &&
      !(await isTallWallAt(pos.x + 2 * dx, pos.y, pos.z + 2 * dz))
    ) {
      return {
        position: { x: pos.x + dx, y: pos.y, z: pos.z + dz },
        facing: opp,
        headPosition: pos,
        autoAligned: true,
      };
    }
    return {
      position: pos,
      facing: expDir,
      headPosition: { x: pos.x + dx, y: pos.y, z: pos.z + dz },
      autoAligned: false,
    };
  }

  // 无显式 facing：综合评估包含 pos 的所有合法两格摆法，靠墙时强优先「枕头紧贴墙面、床尾朝向室内」，房间中央则自由顺向放置
  let best = null;
  for (const dirName of ['north', 'south', 'east', 'west']) {
    const [dx, dz] = BED_CARDINAL_VECS[dirName];
    const pairs = [
      { foot: pos, head: { x: pos.x + dx, y: pos.y, z: pos.z + dz }, isFootAtPos: true },
      { foot: { x: pos.x - dx, y: pos.y, z: pos.z - dz }, head: pos, isFootAtPos: false },
    ];
    for (const pair of pairs) {
      const other = pair.isFootAtPos ? pair.head : pair.foot;
      if (!(await isFreeBedCell(other.x, other.y, other.z))) continue;
      const headWall = await isTallWallAt(pair.head.x + dx, pair.head.y, pair.head.z + dz);
      const footWall = await isTallWallAt(pair.foot.x - dx, pair.foot.y, pair.foot.z - dz);
      let sideWall = false;
      for (const [px, pz] of BED_PERP_VECS[dirName]) {
        if (await isTallWallAt(pair.head.x + px, pair.head.y, pair.head.z + pz)) {
          sideWall = true;
          break;
        }
      }
      let score = 0;
      if (headWall) score += 100;
      if (footWall && !headWall) score -= 80;
      if (sideWall) score += 12;
      if (botPos) {
        const dot = (pair.head.x - pair.foot.x) * (pair.foot.x + 0.5 - botPos.x) +
          (pair.head.z - pair.foot.z) * (pair.foot.z + 0.5 - botPos.z);
        if (dot > 0) score += 5;
      }
      if (pair.isFootAtPos) score += 2;
      if (!best || score > best.score) {
        best = {
          position: pair.foot,
          facing: dirName,
          headPosition: pair.head,
          autoAligned: !pair.isFootAtPos || headWall,
          score,
        };
      }
    }
  }
  if (best) {
    return {
      position: best.position,
      facing: best.facing,
      headPosition: best.headPosition,
      autoAligned: best.autoAligned,
    };
  }
  const vec = BED_CARDINAL_VECS[fallbackFacing];
  return {
    position: pos,
    facing: fallbackFacing,
    headPosition: vec ? { x: pos.x + vec[0], y: pos.y, z: pos.z + vec[1] } : null,
    autoAligned: false,
  };
}

function inferAutoUtilityFacing(explicitFacing, itemName, botPos, placePos) {
  const explicit = parseUtilityFacing(explicitFacing);
  if (explicit) return explicit;
  const n = normName(itemName);
  const isBed = n === 'bed' || n.endsWith('_bed');
  if (!DIRECTIONAL_UTILITY_NAMES.has(n) && !isBed) return '';
  if (!botPos || !placePos) return '';
  const sign = isBed ? -1 : 1;
  const dx = sign * (botPos.x - (placePos.x + 0.5));
  const dz = sign * (botPos.z - (placePos.z + 0.5));
  if (Math.abs(dx) < 1e-6 && Math.abs(dz) < 1e-6) return '';
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz >= 0 ? 'south' : 'north';
}

function inferUtilityKind(itemName) {
  const n = normName(itemName);
  if (n === 'crafting_table') return 'crafting_table';
  if (n === 'furnace' || n === 'blast_furnace' || n === 'smoker') return 'furnace';
  if (n === 'chest' || n === 'trapped_chest' || n === 'barrel') return 'chest';
  if (n === 'bed' || n.endsWith('_bed')) return 'bed';
  if (n === 'wooden_door' || n.endsWith('_door') || n.endsWith('_fence_gate')) return 'door';
  return null;
}

function isKindNameCompatible(itemName, foundName, utilityKind) {
  if (!foundName || typeof foundName !== 'string') return true;
  const req = normName(itemName);
  const got = normName(foundName);
  if (!got) return true;
  if (req === got) return true;
  if (utilityKind === 'bed') return got === 'bed' || got.endsWith('_bed');
  if (utilityKind === 'door') return got.endsWith('_door') || got.endsWith('_fence_gate');
  if (utilityKind === 'chest') return req === 'chest' && (got === 'chest' || got === 'barrel');
  return false;
}

function normalizePos(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function dist3(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

async function moveNearSingle(api, pos, distance, timeoutMs, finalPosition) {
  let res;
  try {
    res = await api.actions.moveNear({
      position: pos,
      ...(finalPosition ? { finalPosition } : {}),
      distance,
      timeoutMs,
    });
  } finally {
    if (!api.aborted) {
      try {
        await api.actions.stopMove();
      } catch {
        // ignore
      }
    }
  }
  return res ?? { ok: false, outcome: 'failure', reason: 'move_failed' };
}

async function moveNearIfNeeded(api, pos, distance, timeoutMs) {
  const vitals = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (vitals?.position) {
    const d = dist3(vitals.position, pos);
    if (d <= distance + 0.5) {
      return { ok: true, outcome: 'success', moved: false };
    }
    if (d > 24) {
      const ratio = 24 / d;
      const mid = {
        x: Number((vitals.position.x + (pos.x - vitals.position.x) * ratio).toFixed(2)),
        y: Number((vitals.position.y + (pos.y - vitals.position.y) * ratio).toFixed(2)),
        z: Number((vitals.position.z + (pos.z - vitals.position.z) * ratio).toFixed(2)),
      };
      const hopRes = await moveNearSingle(api, mid, 3.5, 12000, pos);
      if (api.aborted) {
        return { ok: false, outcome: 'aborted', reason: 'aborted' };
      }
      if (!isActionOk(hopRes)) {
        const r = hopRes?.reason;
        if (
          r === 'out_of_autonomy_radius' ||
          r === 'halted' ||
          r === 'interrupted' ||
          r === 'recovering'
        ) {
          return hopRes;
        }
      }
      const afterHop = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      if (afterHop?.position && dist3(afterHop.position, pos) <= distance + 0.5) {
        return { ok: true, outcome: 'success', moved: true };
      }
    }
  }
  const finalRes = await moveNearSingle(api, pos, distance, Math.max(10000, Math.min(14000, timeoutMs)));
  return { ...finalRes, moved: isActionOk(finalRes) };
}

async function recordBaseWorkshopIfRequested(api, params, itemName, utilityKind, placedPos) {
  const wantBase = params?.recordBaseWorkshop === true || params?.isBase === true;
  if (!wantBase || typeof api.actions.recordBaseWorkshop !== 'function') {
    return { recorded: false };
  }
  const center = normalizePos(params?.center) ?? placedPos;
  const baseName =
    typeof params?.baseName === 'string' && params.baseName.trim()
      ? params.baseName.trim()
      : typeof params?.label === 'string' && params.label.trim()
        ? params.label.trim()
        : undefined;

  const dedup = new Map();
  const pushUtil = (kind, rawPos) => {
    const p = normalizePos(rawPos);
    const k = normName(kind);
    if (!p || !k) return;
    const key = `${k}@${p.x},${p.y},${p.z}`;
    if (!dedup.has(key)) dedup.set(key, { kind: k, position: p });
  };

  if (Array.isArray(params?.utilities)) {
    for (const u of params.utilities) {
      if (u && typeof u === 'object') pushUtil(u.kind, u.position);
    }
  }
  pushUtil(utilityKind || itemName, placedPos);

  if (typeof api.sense.worldLedger === 'function') {
    for (const k of ['crafting_table', 'furnace', 'chest', 'bed', 'door']) {
      try {
        const existing = await api.sense.worldLedger({
          action: 'find_base_utility',
          kind: k,
          maxDistance: 24,
        });
        if (api.aborted) return { recorded: false };
        if (existing?.ok && existing.found && existing.match?.position) {
          const matchBase = existing.match.baseName;
          if (
            (!baseName || !matchBase || matchBase === baseName) &&
            dist3(center, existing.match.position) <= 16
          ) {
            pushUtil(existing.match.kind || k, existing.match.position);
          }
        }
      } catch {
        // ignore ledger merge failures
      }
    }
  }

  try {
    const res = await api.actions.recordBaseWorkshop({
      kind: utilityKind || normName(itemName),
      position: placedPos,
      center,
      utilities: Array.from(dedup.values()),
      ...(baseName ? { baseName } : {}),
      ...(typeof params?.pinned === 'boolean' ? { pinned: params.pinned } : {}),
    });
    return {
      recorded: Boolean(res?.ok),
      baseName: res?.workshop?.baseName ?? baseName ?? null,
    };
  } catch {
    return { recorded: false };
  }
}

async function tryReuseExistingUtility(api, params, itemName, utilityKind, maxWalkDistance) {
  const excludePositions = [];
  const seenKeys = new Set();
  let lastUnreachable = null;
  let fatal = null;

  const attemptReuse = async (candPos, candName, isFixedBase, source, reportedDist) => {
    const normPos = normalizePos(candPos) ?? candPos;
    const key = posKey(normPos);
    if (seenKeys.has(key)) return { matched: false };
    seenKeys.add(key);
    excludePositions.push(normPos);

    if (!isKindNameCompatible(itemName, candName, utilityKind)) {
      return { matched: false };
    }

    const vitals = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    if (api.aborted) return { aborted: true };

    const actualDist =
      vitals?.position
        ? dist3(vitals.position, normPos)
        : typeof reportedDist === 'number'
          ? reportedDist
          : null;

    let movedNear = false;
    if (actualDist === null || actualDist > 3.5) {
      const mv = await moveNearIfNeeded(api, normPos, 2.5, 14000);
      if (api.aborted) return { aborted: true };
      if (!isActionOk(mv)) {
        const reason = mv?.reason ?? 'cannot_reach_utility';
        if (reason === 'halted' || reason === 'interrupted' || reason === 'recovering') {
          fatal = { ok: false, outcome: 'failure', reason, itemName, position: normPos };
          return { fatal: true };
        }
        lastUnreachable = { position: normPos, reason, dist: actualDist ?? Infinity };
        return { matched: false };
      }
      movedNear = Boolean(mv.moved);
    }

    const baseRec = await recordBaseWorkshopIfRequested(api, params, itemName, utilityKind, normPos);
    const fixed = Boolean(isFixedBase || baseRec.recorded);
    return {
      matched: true,
      result: {
        ok: true,
        outcome: 'success',
        reused: true,
        isFixedBase: fixed,
        source: source ?? 'scan',
        placementScope: fixed ? 'base_workshop' : 'existing',
        itemName,
        kind: utilityKind,
        position: normPos,
        ...(movedNear ? { movedNear: true } : {}),
        ...(baseRec.recorded ? { workshopRecorded: true } : {}),
      },
    };
  };

  if (typeof api.sense.findUtilityBlock === 'function') {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const found = await api.sense.findUtilityBlock({
        kind: utilityKind,
        maxDistance: 48,
        includeBaseAnchor: true,
        ...(excludePositions.length > 0 ? { excludePositions } : {}),
      });
      if (api.aborted) {
        return { aborted: true };
      }
      if (!found?.found || !found.position) {
        break;
      }
      const probe = await attemptReuse(
        found.position,
        found.name,
        found.isFixedBase,
        found.source,
        found.distance,
      );
      if (probe.aborted) return { aborted: true };
      if (probe.fatal) return { matched: false, fatal };
      if (probe.matched) return { matched: true, result: probe.result };
    }
  }

  if (typeof api.sense.worldLedger === 'function') {
    const wl = await api.sense.worldLedger({
      action: 'find_base_utility',
      kind: utilityKind,
      maxDistance: 48,
      ...(excludePositions.length > 0 ? { excludePositions } : {}),
    });
    if (api.aborted) {
      return { aborted: true };
    }
    if (wl?.ok && wl.found && wl.match?.position) {
      const probe = await attemptReuse(
        wl.match.position,
        wl.match.kind,
        true,
        'base_ledger',
        wl.match.distance,
      );
      if (probe.aborted) return { aborted: true };
      if (probe.fatal) return { matched: false, fatal };
      if (probe.matched) return { matched: true, result: probe.result };
    }
  }

  if (lastUnreachable && lastUnreachable.dist <= maxWalkDistance) {
    return {
      matched: false,
      nearbyUnreachable: lastUnreachable,
    };
  }
  return { matched: false };
}

async function pickSafePlaceSpot(api, around, seedBase) {
  const spot1 = await api.sense.findSafeSpot({
    around,
    minRadius: 1,
    maxRadius: 3,
    avoidSelfRadius: 1.2,
    maxYDelta: 2,
    seed: seedBase,
    requireAirFeet: true,
  });
  if (spot1?.found && spot1.position) return spot1;
  return await api.sense.findSafeSpot({
    around,
    minRadius: 1,
    maxRadius: 4,
    avoidSelfRadius: 1.0,
    maxYDelta: 2,
    seed: seedBase + 1,
    requireAirFeet: true,
  });
}

export async function run(api, params) {
  let itemName = resolveRequestedUtilityItem(params);
  const maxWalkDistance = Math.max(4, Math.min(32, Number(params?.maxWalkDistance) || 16));
  const utilityKind = inferUtilityKind(itemName);

  const hasRawPos = params?.position !== undefined && params?.position !== null;
  const explicitPos = normalizePos(params?.position);
  if (hasRawPos && !explicitPos) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_position',
      itemName,
    };
  }

  const forceDuplicate =
    params?.forcePlace === true ||
    params?.forceDuplicate === true ||
    params?.force === true ||
    params?.allowDuplicate === true;
  const reuseExisting = params?.reuseExisting !== false && !explicitPos && !forceDuplicate && params?.forcePlace !== true;

  if (reuseExisting && utilityKind) {
    const reuseRes = await tryReuseExistingUtility(api, params, itemName, utilityKind, maxWalkDistance);
    if (reuseRes.aborted || api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
    }
    if (reuseRes.fatal) {
      return reuseRes.fatal;
    }
    if (reuseRes.matched) {
      return reuseRes.result;
    }
  }

  if (typeof api.sense.inventory === 'function') {
    const inv = await api.sense.inventory();
    if (!inv || !inv.readable) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'inventory_unreadable',
        itemName,
        detail: '无法读取背包，取消放置动作',
      };
    }
    let matchedItem =
      Array.isArray(inv.items)
        ? inv.items.find((it) => it && it.name === itemName && it.count > 0)
        : null;
    if (!matchedItem && itemName === 'bed' && Array.isArray(inv.items)) {
      matchedItem = inv.items.find(
        (it) => it && typeof it.name === 'string' && (it.name === 'bed' || it.name.endsWith('_bed')) && it.count > 0,
      );
      if (matchedItem) {
        itemName = matchedItem.name;
      }
    }
    if (!matchedItem) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'missing_item',
        itemName,
        detail: `背包中没有 ${itemName}`,
      };
    }
  }

  let targetPos = explicitPos;
  let aroundPos = null;
  if (!targetPos) {
    const vitals = await api.sense.vitals();
    aroundPos = vitals?.position ?? null;
    if (!aroundPos) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'vitals_unavailable',
        itemName,
      };
    }
    if (typeof api.sense.findSafeSpot !== 'function') {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'safe_spot_unavailable',
        itemName,
      };
    }
    const spot = await pickSafePlaceSpot(api, aroundPos, 1);
    if (!spot?.found || !spot.position) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'no_safe_spot',
        itemName,
        detail: '周围没有找到适合放置方块的安全位置',
      };
    }
    targetPos = normalizePos(spot.position);
  }

  if (!targetPos) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_position',
      itemName,
    };
  }

  const moveAndPlace = async (posToPlace) => {
    const vitalsNow = await api.sense.vitals();
    if (vitalsNow?.position) {
      const d = dist3(vitalsNow.position, posToPlace);
      if (d > maxWalkDistance) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'target_too_far',
          itemName,
          position: posToPlace,
          distance: Math.round(d * 10) / 10,
        };
      }
      if (d > 3.5) {
        const moveRes = await moveNearIfNeeded(api, posToPlace, 2.5, 10000);
        if (api.aborted) {
          return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
        }
        if (!isActionOk(moveRes)) {
          return {
            ok: false,
            outcome: 'failure',
            reason: moveRes?.reason ?? 'move_failed',
            itemName,
            position: posToPlace,
          };
        }
      }
    }

    if (api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
    }

    let actualPos = posToPlace;
    let chosenFacing = inferAutoUtilityFacing(params?.facing, itemName, vitalsNow?.position, posToPlace);
    let bedHeadPos = null;
    let pillowAutoAligned = false;
    if (isBedItemName(itemName)) {
      const smartBed = await resolveSmartBedPlacement(
        api,
        posToPlace,
        parseUtilityFacing(params?.facing),
        vitalsNow?.position ?? null,
        params?.keepExactFacing === true,
      );
      if (api.aborted) {
        return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
      }
      actualPos = smartBed.position;
      chosenFacing = smartBed.facing;
      bedHeadPos = smartBed.headPosition;
      pillowAutoAligned = smartBed.autoAligned;
      // 若自动贴墙调整床尾位后恰好与自身站位重叠，先安全迈开再放床
      const curNow = (await api.sense.vitals?.())?.position ?? vitalsNow?.position ?? null;
      if (
        curNow &&
        (overlapsBedCell(curNow, actualPos) || (bedHeadPos && overlapsBedCell(curNow, bedHeadPos))) &&
        typeof api.actions.moveNear === 'function'
      ) {
        let stepSpot = null;
        if (typeof api.sense.findSafeSpot === 'function') {
          const excl = bedHeadPos ? [actualPos, bedHeadPos] : [actualPos];
          const sp = await api.sense.findSafeSpot({
            around: actualPos,
            minRadius: 1.5,
            maxRadius: 3.5,
            avoidSelfRadius: 0,
            maxYDelta: 1,
            requireAirFeet: true,
            excludePositions: excl,
          });
          if (sp?.found && sp.position) stepSpot = sp.position;
        }
        if (stepSpot) {
          await moveNearSingle(api, stepSpot, 0.7, 4500);
          if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
        }
      }
    }
    const placed = await api.actions.place({
      position: actualPos,
      itemName,
      ...(chosenFacing ? { facing: chosenFacing } : {}),
    });
    if (api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
    }
    const rawPlacedName = typeof placed?.placed === 'string' && placed.placed.trim() ? normName(placed.placed) : '';
    const placedMatchesExpected =
      !rawPlacedName ||
      rawPlacedName === normName(itemName) ||
      (normName(itemName) === 'torch' && rawPlacedName === 'wall_torch') ||
      (normName(itemName) === 'soul_torch' && rawPlacedName === 'soul_wall_torch') ||
      (normName(itemName) === 'redstone_torch' && rawPlacedName === 'redstone_wall_torch') ||
      (utilityKind !== null && isKindNameCompatible(itemName, rawPlacedName, utilityKind));
    const ok = isActionOk(placed) && placedMatchesExpected;
    const finalFoot = normalizePos(placed?.position) ?? actualPos;
    const fVec = BED_CARDINAL_VECS[chosenFacing];
    const finalHead =
      ok && isBedItemName(itemName)
        ? (bedHeadPos ?? (fVec ? { x: finalFoot.x + fVec[0], y: finalFoot.y, z: finalFoot.z + fVec[1] } : null))
        : null;
    const mismatchDetail = !placedMatchesExpected
      ? `预期放置 ${itemName}，但实际落下了 ${rawPlacedName}，请检查背包与目标格`
      : null;
    return {
      ok,
      outcome: ok ? (placed?.outcome ?? 'success') : (placedMatchesExpected ? (placed?.outcome ?? 'failure') : 'failure'),
      reason: ok ? null : (placedMatchesExpected ? (placed?.reason ?? 'place_failed') : 'placed_wrong_block'),
      itemName,
      ...(rawPlacedName && !placedMatchesExpected ? { placedBlock: rawPlacedName } : {}),
      position: finalFoot,
      ...(chosenFacing ? { facing: chosenFacing } : {}),
      ...(finalHead ? { bedFootPosition: finalFoot, bedHeadPosition: finalHead } : {}),
      ...(ok && pillowAutoAligned ? { pillowAutoAlignedToWall: true } : {}),
      detail: mismatchDetail ?? placed?.detail ?? null,
    };
  };

  let placeOut = await moveAndPlace(targetPos);
  if (
    !placeOut.ok &&
    placeOut.outcome !== 'aborted' &&
    !explicitPos &&
    aroundPos &&
    typeof api.sense.findSafeSpot === 'function' &&
    (placeOut.reason === 'protected_zone' || placeOut.reason === 'protected_player_structure')
  ) {
    const altSpot = await api.sense.findSafeSpot({
      around: aroundPos,
      minRadius: 2,
      maxRadius: 5,
      avoidSelfRadius: 1.0,
      maxYDelta: 2,
      seed: 3,
      requireAirFeet: true,
      excludePositions: [targetPos],
    });
    let altPos = altSpot?.found && altSpot.position ? normalizePos(altSpot.position) : null;
    if ((!altPos || posKey(altPos) === posKey(targetPos)) && Array.isArray(altSpot?.spots)) {
      for (const s of altSpot.spots) {
        const sp = s?.position ? normalizePos(s.position) : null;
        if (sp && posKey(sp) !== posKey(targetPos)) {
          altPos = sp;
          break;
        }
      }
    }
    if (altPos && posKey(altPos) !== posKey(targetPos)) {
      placeOut = await moveAndPlace(altPos);
    }
  }

  if (!placeOut.ok) {
    return placeOut;
  }

  const baseRec = await recordBaseWorkshopIfRequested(api, params, itemName, utilityKind, placeOut.position);
  return {
    ...placeOut,
    reused: false,
    isFixedBase: Boolean(baseRec.recorded),
    placementScope: baseRec.recorded ? 'base_workshop' : 'wilderness',
    source: 'placed',
    ...(utilityKind ? { kind: utilityKind } : {}),
    ...(baseRec.recorded ? { workshopRecorded: true } : {}),
  };
}
