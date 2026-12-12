export const meta = {
  name: 'store_or_fetch_chest',
  description: '查看、存入或取出附近或指定箱子/木桶中的物品（批量存箱默认保留必需工具、武器、护甲与随身食物）。',
  params: {
    mode: {
      type: 'string',
      default: 'store',
      description: '操作模式：inspect（查看）/ store（存入）/ fetch（取出）',
    },
    itemName: {
      type: 'string',
      description: '单个物品 ID（如 cobblestone / iron_ingot）；store 模式留空时批量存放多余物资并保留随身必需装备与食物',
    },
    count: {
      type: 'number',
      description: '存取数量（正整数；缺省时转移全部匹配数量）',
    },
    items: {
      type: 'array',
      description: '可选：批量物品列表 [{ itemName, count? }]，优先于 itemName/count',
    },
    position: {
      type: 'object',
      description: '可选：指定箱子/木桶坐标 { x, y, z }；留空则自动查找附近可用容器',
    },
    searchRadius: {
      type: 'number',
      default: 16,
      description: '未指定坐标时查找附近容器的半径（格，4–32）',
    },
    keepEssentialGear: {
      type: 'boolean',
      default: true,
      description: '批量 store 时是否保留工具、武器、护甲、盾牌、弓箭、少量火把与随身食物（默认 true）',
    },
  },
};

const SAFE_FOOD_SET = new Set([
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'cooked_rabbit',
  'cooked_cod',
  'cooked_salmon',
  'bread',
  'baked_potato',
  'golden_carrot',
  'golden_apple',
  'enchanted_golden_apple',
  'apple',
  'carrot',
  'melon_slice',
  'sweet_berries',
  'pumpkin_pie',
  'beetroot_soup',
  'mushroom_stew',
  'rabbit_stew',
  'cookie',
  'beef',
  'porkchop',
  'chicken',
  'mutton',
  'rabbit',
  'cod',
  'salmon',
  'potato',
  'dried_kelp',
  'beetroot',
]);

const EXACT_ESSENTIALS = new Set([
  'bow',
  'crossbow',
  'shield',
  'trident',
  'mace',
  'elytra',
  'flint_and_steel',
  'fishing_rod',
  'shears',
  'totem_of_undying',
  'compass',
  'clock',
]);

const TOOL_OR_ARMOR_SUFFIXES = [
  '_pickaxe',
  '_axe',
  '_shovel',
  '_hoe',
  '_sword',
  '_helmet',
  '_chestplate',
  '_leggings',
  '_boots',
];

function normName(raw) {
  if (typeof raw !== 'string') return '';
  const t = raw.trim().toLowerCase();
  return t.startsWith('minecraft:') ? t.slice('minecraft:'.length) : t;
}

function isActionOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

function normalizePos(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function posKey(p) {
  return `${p.x},${p.y},${p.z}`;
}

function distToBlockCenter(pos, blockPos) {
  const dx = blockPos.x + 0.5 - pos.x;
  const dy = blockPos.y + 0.5 - (pos.y + 1.0);
  const dz = blockPos.z + 0.5 - pos.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function isEssentialKeepItem(itemName) {
  if (EXACT_ESSENTIALS.has(itemName) || SAFE_FOOD_SET.has(itemName)) return true;
  for (const suffix of TOOL_OR_ARMOR_SUFFIXES) {
    if (itemName.endsWith(suffix)) return true;
  }
  return false;
}

function validateCountField(raw) {
  if (raw === undefined || raw === null) return { ok: true, count: undefined };
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0 || n > 2304) {
    return { ok: false };
  }
  return { ok: true, count: n };
}

async function moveNearIfNeeded(api, pos, distance, timeoutMs) {
  const vitals = await api.sense.vitals();
  if (vitals?.position && distToBlockCenter(vitals.position, pos) <= 4.0) {
    return { ok: true, outcome: 'success' };
  }
  let res;
  try {
    res = await api.actions.moveNear({
      position: pos,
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

function buildBulkDepositPlan(inv, keepEssentialGear) {
  const counts = new Map();
  const order = [];
  for (const it of inv.items ?? []) {
    if (!it || !it.name || !(it.count > 0)) continue;
    const name = normName(it.name);
    if (!name) continue;
    if (!counts.has(name)) order.push(name);
    counts.set(name, (counts.get(name) ?? 0) + it.count);
  }

  const hasBow = counts.has('bow') || counts.has('crossbow');
  const specs = [];
  const keptItems = [];

  for (const name of order) {
    const total = counts.get(name) ?? 0;
    if (total <= 0) continue;

    if (keepEssentialGear) {
      if (isEssentialKeepItem(name)) {
        keptItems.push({ itemName: name, count: total });
        continue;
      }
      if ((name === 'torch' || name === 'soul_torch')) {
        const keepTorch = Math.min(total, 16);
        keptItems.push({ itemName: name, count: keepTorch });
        const surplus = total - keepTorch;
        if (surplus > 0) {
          specs.push({ itemName: name, count: surplus });
        }
        continue;
      }
      if (hasBow && (name === 'arrow' || name === 'spectral_arrow' || name === 'tipped_arrow')) {
        keptItems.push({ itemName: name, count: total });
        continue;
      }
    }
    specs.push({ itemName: name, count: total });
  }

  return { specs, keptItems };
}

export async function run(api, params) {
  if (typeof api.actions.useChest !== 'function') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'use_chest_unavailable',
    };
  }

  const rawMode = String(params?.mode ?? params?.action ?? 'store').trim().toLowerCase();
  const action =
    rawMode === 'inspect'
      ? 'inspect'
      : rawMode === 'store' || rawMode === 'deposit'
        ? 'deposit'
        : rawMode === 'fetch' || rawMode === 'withdraw'
          ? 'withdraw'
          : null;
  if (action === null) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_mode',
      detail: `不支持的模式: ${rawMode}`,
    };
  }

  const explicitCount = validateCountField(params?.count);
  if (!explicitCount.ok) {
    return { ok: false, outcome: 'failure', reason: 'invalid_count' };
  }

  let specs = null;
  let keptItems = [];
  if (action !== 'inspect') {
    if (Array.isArray(params?.items)) {
      if (params.items.length === 0) {
        return { ok: false, outcome: 'failure', reason: 'invalid_items_list' };
      }
      specs = [];
      for (const entry of params.items) {
        if (!entry || typeof entry !== 'object') {
          return { ok: false, outcome: 'failure', reason: 'invalid_item' };
        }
        const name = normName(entry.itemName);
        if (!name) {
          return { ok: false, outcome: 'failure', reason: 'invalid_item' };
        }
        const c = validateCountField(entry.count);
        if (!c.ok) {
          return { ok: false, outcome: 'failure', reason: 'invalid_count' };
        }
        specs.push(c.count !== undefined ? { itemName: name, count: c.count } : { itemName: name });
      }
    } else if (params?.itemName !== undefined && params?.itemName !== null) {
      if (typeof params.itemName !== 'string') {
        return { ok: false, outcome: 'failure', reason: 'invalid_item' };
      }
      const name = normName(params.itemName);
      if (name !== '' && name !== 'all') {
        specs = [
          explicitCount.count !== undefined
            ? { itemName: name, count: explicitCount.count }
            : { itemName: name },
        ];
      }
    }

    if (specs === null) {
      if (action === 'withdraw') {
        return { ok: false, outcome: 'failure', reason: 'missing_item_name' };
      }
      if (typeof api.sense.inventory !== 'function') {
        return { ok: false, outcome: 'failure', reason: 'inventory_unreadable' };
      }
      const inv = await api.sense.inventory();
      if (!inv || !inv.readable) {
        return { ok: false, outcome: 'failure', reason: 'inventory_unreadable' };
      }
      const keepEssentialGear = params?.keepEssentialGear !== false;
      const bulk = buildBulkDepositPlan(inv, keepEssentialGear);
      specs = bulk.specs;
      keptItems = bulk.keptItems;
      if (specs.length === 0) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'nothing_to_store',
          keptItems,
        };
      }
    }
  }

  const pinnedPos = normalizePos(params?.position);
  if (params?.position !== undefined && params?.position !== null && pinnedPos === null) {
    return { ok: false, outcome: 'failure', reason: 'invalid_position' };
  }

  const searchRadius = Math.max(4, Math.min(32, Number(params?.searchRadius) || 16));
  const excludePositions = [];
  const maxAttempts = pinnedPos ? 1 : 4;
  let lastFailure = null;

  const requestedMeta =
    specs !== null && specs.length === 1
      ? { itemName: specs[0].itemName }
      : specs !== null && specs.length > 1
        ? { items: specs }
        : {};

  let remainingSpecs = specs !== null ? specs.map((s) => ({ ...s })) : null;
  const aggregatedMap = new Map();
  const aggregatedOrder = [];
  let totalCountAll = 0;
  let lastSuccessPos = null;
  const visitedPositions = [];
  let lastContainerType = 'chest';
  let lastRemainingInContainer = undefined;

  const mergeTransferred = (batch, batchTransferred) => {
    const byName = new Map();
    if (Array.isArray(batchTransferred)) {
      for (const t of batchTransferred) {
        if (t && typeof t.itemName === 'string') {
          byName.set(t.itemName, t);
        }
      }
    }
    const nextRemaining = [];
    for (const spec of batch) {
      const entry = byName.get(spec.itemName);
      const moved = entry && typeof entry.moved === 'number' ? entry.moved : 0;
      const reportedReq =
        entry && typeof entry.requested === 'number' && entry.requested > 0
          ? entry.requested
          : spec.count ?? moved;
      const prev = aggregatedMap.get(spec.itemName);
      if (!prev) {
        aggregatedOrder.push(spec.itemName);
        aggregatedMap.set(spec.itemName, {
          itemName: spec.itemName,
          requested: spec.count ?? reportedReq,
          moved,
          ...(entry?.reason ? { reason: entry.reason } : {}),
        });
      } else {
        prev.moved += moved;
        if (prev.requested === 0 && reportedReq > 0) {
          prev.requested = reportedReq;
        }
        if (entry?.reason) {
          prev.reason = entry.reason;
        }
      }
      if (spec.count !== undefined) {
        const rem = spec.count - moved;
        const canRetryAnotherChest =
          rem > 0 &&
          ((action === 'deposit' && entry?.reason !== 'item_not_in_inventory' && entry?.reason !== 'unknown_item') ||
            (action === 'withdraw' && !pinnedPos && entry?.reason !== 'inventory_full' && entry?.reason !== 'unknown_item'));
        if (canRetryAnotherChest) {
          nextRemaining.push({ itemName: spec.itemName, count: rem });
        }
      } else if (action === 'withdraw' && moved === 0 && !pinnedPos && entry?.reason === 'item_not_in_chest') {
        nextRemaining.push({ itemName: spec.itemName });
      }
    }
    return nextRemaining;
  };

  const buildTransferredList = () =>
    aggregatedOrder.map((name) => {
      const e = aggregatedMap.get(name);
      return {
        itemName: e.itemName,
        requested: e.requested,
        moved: e.moved,
        partial: e.requested > 0 && e.moved > 0 && e.moved < e.requested,
        ...(((e.requested > 0 && e.moved < e.requested) || (e.moved === 0 && Boolean(e.reason))) && e.reason
          ? { reason: e.reason }
          : {}),
      };
    });

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (api.aborted) {
      const transferred = buildTransferredList();
      return {
        ok: false,
        outcome: 'interrupted',
        reason: 'aborted',
        ...(lastSuccessPos !== null ? { position: lastSuccessPos } : {}),
        ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
        ...requestedMeta,
      };
    }

    let targetPos = pinnedPos;
    if (!targetPos) {
      if (typeof api.sense.findUtilityBlock !== 'function') {
        return { ok: false, outcome: 'failure', reason: 'find_utility_unavailable', ...requestedMeta };
      }
      const found = await api.sense.findUtilityBlock({
        kind: 'chest',
        maxDistance: searchRadius,
        excludePositions,
      });
      if (!found || !found.found || !found.position) {
        if (totalCountAll > 0) break;
        if (lastFailure !== null) return lastFailure;
        return { ok: false, outcome: 'failure', reason: 'no_chest_found', ...requestedMeta };
      }
      targetPos = normalizePos(found.position);
      if (!targetPos) {
        if (totalCountAll > 0) break;
        return { ok: false, outcome: 'failure', reason: 'no_chest_found', ...requestedMeta };
      }
    }

    const moveRes = await moveNearIfNeeded(api, targetPos, 2.8, 12_000);
    if (api.aborted || moveRes.outcome === 'interrupted') {
      const transferred = buildTransferredList();
      return {
        ok: false,
        outcome: 'interrupted',
        reason: moveRes.reason ?? 'aborted',
        position: targetPos,
        ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
        ...requestedMeta,
      };
    }

    const vitalsAfterMove = await api.sense.vitals();
    const withinReach =
      vitalsAfterMove?.position &&
      distToBlockCenter(vitalsAfterMove.position, targetPos) <= 4.5;
    if (!isActionOk(moveRes) && !withinReach) {
      const failObj = {
        ok: false,
        outcome: moveRes.outcome ?? 'failure',
        reason: moveRes.reason ?? 'cannot_reach_chest',
        position: targetPos,
        ...requestedMeta,
      };
      if (pinnedPos || moveRes.reason === 'out_of_autonomy_radius') {
        if (totalCountAll > 0) break;
        return failObj;
      }
      lastFailure = failObj;
      excludePositions.push({ x: targetPos.x, y: targetPos.y, z: targetPos.z });
      continue;
    }

    if (action === 'inspect') {
      const res = await api.actions.useChest({
        position: targetPos,
        action: 'inspect',
      });
      if (api.aborted || res?.outcome === 'interrupted') {
        return {
          ok: false,
          outcome: 'interrupted',
          reason: res?.reason ?? 'aborted',
          position: targetPos,
        };
      }
      if (isActionOk(res)) {
        const payload = res.output && typeof res.output === 'object' ? res.output : res;
        return {
          ok: true,
          outcome: 'success',
          status: 'inspected',
          mode: rawMode,
          action,
          position: payload.position ?? targetPos,
          containerType: payload.containerType ?? 'chest',
          ...(payload.items !== undefined ? { items: payload.items } : {}),
          ...(payload.slotsTotal !== undefined ? { slotsTotal: payload.slotsTotal } : {}),
          ...(payload.emptySlots !== undefined ? { emptySlots: payload.emptySlots } : {}),
        };
      }
      return {
        ok: false,
        outcome: res?.outcome ?? 'failure',
        reason: res?.reason ?? 'container_failed',
        ...(typeof res?.detail === 'string' && res.detail !== '' ? { detail: res.detail } : {}),
        position: targetPos,
        ...(res?.containerType ? { containerType: res.containerType } : {}),
      };
    }

    let moveToNextChest = false;
    while (remainingSpecs !== null && remainingSpecs.length > 0) {
      if (api.aborted) {
        const transferred = buildTransferredList();
        return {
          ok: false,
          outcome: 'interrupted',
          reason: 'aborted',
          position: targetPos,
          ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
          ...requestedMeta,
        };
      }

      const batch = remainingSpecs.slice(0, 27);
      const tail = remainingSpecs.slice(27);
      const res = await api.actions.useChest({
        position: targetPos,
        action,
        items: batch,
      });
      if (api.aborted || res?.outcome === 'interrupted') {
        const payload = res?.output && typeof res.output === 'object' ? res.output : res;
        if (Array.isArray(payload?.transferred)) {
          totalCountAll += typeof payload.totalCount === 'number' ? payload.totalCount : 0;
          mergeTransferred(batch, payload.transferred);
        }
        const transferred = buildTransferredList();
        return {
          ok: false,
          outcome: 'interrupted',
          reason: res?.reason ?? 'aborted',
          position: targetPos,
          ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
          ...requestedMeta,
        };
      }

      if (isActionOk(res)) {
        const payload = res.output && typeof res.output === 'object' ? res.output : res;
        const movedThisCall =
          typeof payload.totalCount === 'number' && Number.isFinite(payload.totalCount)
            ? payload.totalCount
            : 0;
        totalCountAll += movedThisCall;
        lastSuccessPos = payload.position ?? targetPos;
        lastContainerType = payload.containerType ?? lastContainerType;
        if (payload.remainingInContainer !== undefined) {
          lastRemainingInContainer = payload.remainingInContainer;
        }
        if (visitedPositions.length === 0 || posKey(visitedPositions[visitedPositions.length - 1]) !== posKey(targetPos)) {
          visitedPositions.push(lastSuccessPos);
        }

        const leftoverFromBatch = mergeTransferred(batch, payload.transferred);
        remainingSpecs = [...leftoverFromBatch, ...tail];

        const batchHitChestLimit =
          leftoverFromBatch.length > 0 &&
          Array.isArray(payload.transferred) &&
          payload.transferred.some(
            (t) =>
              (action === 'deposit' && t?.reason === 'container_full') ||
              (action === 'withdraw' && t?.reason === 'item_not_in_chest'),
          );
        if (batchHitChestLimit && !pinnedPos) {
          moveToNextChest = true;
          break;
        }
        if (leftoverFromBatch.length > 0 && pinnedPos) {
          break;
        }
        continue;
      }

      const reason = res?.reason ?? 'container_failed';
      const resOut = res?.output && typeof res.output === 'object' ? res.output : res;
      const failObj = {
        ok: false,
        outcome: res?.outcome ?? 'failure',
        reason,
        ...(typeof res?.detail === 'string' && res.detail !== '' ? { detail: res.detail } : {}),
        position: targetPos,
        ...(resOut?.containerType ? { containerType: resOut.containerType } : {}),
        ...(resOut?.remainingInContainer !== undefined ? { remainingInContainer: resOut.remainingInContainer } : {}),
        ...(resOut?.slotsTotal !== undefined ? { slotsTotal: resOut.slotsTotal } : {}),
        ...(resOut?.emptySlots !== undefined ? { emptySlots: resOut.emptySlots } : {}),
        ...(keptItems.length > 0 ? { keptItems } : {}),
        ...requestedMeta,
      };
      const tryAnotherChest =
        !pinnedPos &&
        ((action === 'deposit' && reason === 'container_full') ||
          (action === 'withdraw' && reason === 'item_not_in_chest'));
      if (tryAnotherChest) {
        lastFailure = failObj;
        moveToNextChest = true;
        break;
      }
      if (totalCountAll > 0) {
        lastFailure = failObj;
        break;
      }
      return failObj;
    }

    if (moveToNextChest && remainingSpecs !== null && remainingSpecs.length > 0) {
      excludePositions.push({ x: targetPos.x, y: targetPos.y, z: targetPos.z });
      continue;
    }
    break;
  }

  if (totalCountAll > 0) {
    if (remainingSpecs !== null && remainingSpecs.length > 0) {
      const tailReason =
        lastFailure?.reason ?? (action === 'deposit' ? 'container_full' : 'item_not_in_chest');
      for (const spec of remainingSpecs) {
        const prev = aggregatedMap.get(spec.itemName);
        if (!prev) {
          aggregatedOrder.push(spec.itemName);
          aggregatedMap.set(spec.itemName, {
            itemName: spec.itemName,
            requested: spec.count ?? 0,
            moved: 0,
            reason: tailReason,
          });
        } else if (!prev.reason && prev.moved === 0) {
          prev.reason = tailReason;
        }
      }
    }
    const transferred = buildTransferredList();
    const anyPartial =
      totalCountAll > 0 &&
      (transferred.some(
        (t) => (t.requested > 0 && t.moved < t.requested) || (t.moved === 0 && Boolean(t.reason)),
      ) ||
        (remainingSpecs !== null && remainingSpecs.length > 0));
    return {
      ok: true,
      outcome: 'success',
      status: action === 'deposit' ? 'stored' : 'fetched',
      mode: rawMode,
      action,
      position: lastSuccessPos ?? pinnedPos,
      ...(visitedPositions.length > 1 ? { visitedPositions } : {}),
      containerType: lastContainerType,
      totalCount: totalCountAll,
      partial: anyPartial,
      ...(specs !== null && specs.length === 1 ? { itemName: specs[0].itemName } : {}),
      transferred,
      ...(lastRemainingInContainer !== undefined ? { remainingInContainer: lastRemainingInContainer } : {}),
      ...(keptItems.length > 0 ? { keptItems } : {}),
    };
  }

  return lastFailure ?? { ok: false, outcome: 'failure', reason: 'no_chest_found', ...requestedMeta };
}
