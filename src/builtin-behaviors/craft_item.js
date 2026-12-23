export const meta = {
  name: 'craft_item',
  description: '在背包或工作台合成指定物品（支持原木自动展开与工作台自动靠近或临时放置；mode:"repair" 支持背包 2×2 免费二合一无附魔受损工具）。',
  params: {
    itemName: {
      type: 'string',
      default: '',
      description: '目标物品 ID（兼容 item / name / target 别名），例如 crafting_table / stone_pickaxe / torch / chest；repair 模式下可留空自动挑最旧同类工具',
    },
    count: {
      type: 'number',
      default: 1,
      description: '目标产出份数（1–64，默认 1）',
    },
    mode: {
      type: 'string',
      default: 'craft',
      description: '操作模式：craft（合成物品，默认）/ repair（背包 2×2 合并两件同类无附魔受损工具并+5%耐久，绝不合并附魔装备）',
    },
    autoExpandBase: {
      type: 'boolean',
      default: true,
      description: '材料不足时是否自动将原木展开为木板、木板展开为木棍',
    },
    autoPlaceTable: {
      type: 'boolean',
      default: true,
      description: '需要工作台且附近无工作台时，是否自动合成或放置背包中的工作台',
    },
    tableSearchRadius: {
      type: 'number',
      default: 48,
      description: '查找附近已有或固定基地工作台的半径（格，4–48）',
    },
  },
};

function isActionOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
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
      return { ok: true, outcome: 'success' };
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
        return { ok: true, outcome: 'success' };
      }
    }
  }
  return await moveNearSingle(api, pos, distance, Math.max(10000, Math.min(14000, timeoutMs)));
}

async function findReachableExistingTable(api, maxDistance) {
  const excludePositions = [];
  const seenKeys = new Set();
  let lastMoveFailure = null;
  let hadNearbyUnreachable = false;

  const tryCandidate = async (candPos, isFixedBase, source, reportedDist) => {
    const key = posKey(candPos);
    if (seenKeys.has(key)) return { matched: false };
    seenKeys.add(key);
    excludePositions.push(candPos);

    const mv = await moveNearIfNeeded(api, candPos, 2.5, 14000);
    if (api.aborted) {
      return { aborted: true };
    }
    if (isActionOk(mv)) {
      return {
        matched: true,
        result: {
          found: true,
          position: candPos,
          isFixedBase: Boolean(isFixedBase),
          source: source ?? 'scan',
        },
      };
    }
    const reason = mv?.reason ?? 'cannot_reach_crafting_table';
    if (reason === 'halted' || reason === 'interrupted' || reason === 'recovering') {
      return {
        fatalMoveFailure: { reason, tablePos: candPos },
      };
    }
    if (typeof reportedDist === 'number') {
      if (reportedDist <= 16) hadNearbyUnreachable = true;
    } else if (typeof api.sense.vitals === 'function') {
      const vNow = await api.sense.vitals();
      if (vNow?.position && dist3(vNow.position, candPos) <= 16) {
        hadNearbyUnreachable = true;
      }
    }
    lastMoveFailure = { reason, tablePos: candPos };
    return { matched: false };
  };

  if (typeof api.sense.findUtilityBlock === 'function') {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const foundTable = await api.sense.findUtilityBlock({
        kind: 'crafting_table',
        maxDistance,
        includeBaseAnchor: true,
        ...(excludePositions.length > 0 ? { excludePositions } : {}),
      });
      if (api.aborted) {
        return { aborted: true };
      }
      if (!foundTable?.found || !foundTable.position) {
        break;
      }
      const probe = await tryCandidate(
        foundTable.position,
        foundTable.isFixedBase,
        foundTable.source,
        foundTable.distance,
      );
      if (probe.aborted) return { aborted: true };
      if (probe.fatalMoveFailure) return { found: false, fatalMoveFailure: probe.fatalMoveFailure };
      if (probe.matched) return probe.result;
    }
  }

  if (typeof api.sense.worldLedger === 'function') {
    const wl = await api.sense.worldLedger({
      action: 'find_base_utility',
      kind: 'crafting_table',
      maxDistance,
      ...(excludePositions.length > 0 ? { excludePositions } : {}),
    });
    if (api.aborted) {
      return { aborted: true };
    }
    if (wl?.ok && wl.found && wl.match?.position) {
      const probe = await tryCandidate(
        wl.match.position,
        true,
        'base_ledger',
        wl.match.distance,
      );
      if (probe.aborted) return { aborted: true };
      if (probe.fatalMoveFailure) return { found: false, fatalMoveFailure: probe.fatalMoveFailure };
      if (probe.matched) return probe.result;
    }
  }

  return { found: false, lastMoveFailure, hadNearbyUnreachable };
}

async function safeReclaimTempTable(api, tempTable) {
  if (!tempTable?.position || api.aborted || typeof api.actions.reclaimUtility !== 'function') {
    return { reclaimed: false, skipped: true };
  }
  try {
    const vitals = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    if (api.aborted) return { reclaimed: false, skipped: true };
    if (vitals?.position && dist3(vitals.position, tempTable.position) > 3.5) {
      await moveNearSingle(api, tempTable.position, 2.5, 8000);
      if (api.aborted) return { reclaimed: false, skipped: true };
    }
    const rec = await api.actions.reclaimUtility({
      position: tempTable.position,
      kind: tempTable.kind || 'crafting_table',
    });
    const ok = isActionOk(rec);
    if (typeof api.log === 'function') {
      api.log(
        ok
          ? `[craft_item] 已自动回收野外临时工作台 @(${Math.floor(tempTable.position.x)}, ${Math.floor(tempTable.position.y)}, ${Math.floor(tempTable.position.z)})`
          : `[craft_item] 跳过回收临时工作台：${rec?.reason ?? 'reclaim_skipped'}`,
      );
    }
    return { reclaimed: ok, reason: ok ? null : (rec?.reason ?? 'reclaim_failed') };
  } catch {
    return { reclaimed: false, reason: 'reclaim_error' };
  }
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const mode =
    String(p.mode ?? p.action ?? 'craft')
      .trim()
      .toLowerCase() || 'craft';
  const itemName = [p.itemName, p.item, p.name, p.target, p.targetItem, p.recipe]
    .find((v) => typeof v === 'string' && v.trim() !== '')
    ?.trim() ?? '';

  if (typeof api.actions.craft !== 'function') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'craft_primitive_unavailable',
      ...(itemName ? { itemName } : {}),
    };
  }

  if (mode === 'repair') {
    const repairRes = await api.actions.craft({
      mode: 'repair',
      ...(itemName ? { itemName } : {}),
    });
    if (api.aborted || repairRes?.outcome === 'interrupted') {
      return {
        ok: false,
        outcome: 'aborted',
        mode: 'repair',
        reason: repairRes?.reason ?? 'aborted',
        ...(itemName ? { itemName } : {}),
      };
    }
    if (isActionOk(repairRes)) {
      return {
        ok: true,
        outcome: 'success',
        mode: 'repair',
        itemName: repairRes?.itemName ?? itemName,
        mergedCount: repairRes?.mergedCount ?? 2,
        ...(typeof repairRes?.resultRemainingDurability === 'number'
          ? { resultRemainingDurability: repairRes.resultRemainingDurability }
          : {}),
        ...(typeof repairRes?.maxDurability === 'number'
          ? { maxDurability: repairRes.maxDurability }
          : {}),
      };
    }
    return {
      ok: false,
      outcome: 'failure',
      mode: 'repair',
      reason: repairRes?.reason ?? 'repair_failed',
      ...(repairRes?.itemName || itemName ? { itemName: repairRes?.itemName ?? itemName } : {}),
      ...(repairRes?.detail ? { detail: repairRes.detail } : {}),
    };
  }

  if (!itemName) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'missing_item_name',
      detail: '必须指定要合成的 itemName',
    };
  }
  const rawCount = p.amount ?? p.targetCount ?? p.count ?? 1;

  const count = Math.max(1, Math.min(64, Math.floor(Number(rawCount) || 1)));
  const autoExpandBase = params?.autoExpandBase !== false;
  const autoPlaceTable = params?.autoPlaceTable !== false;
  const rawTableRadius = Number(params?.tableSearchRadius);
  const tableSearchRadius =
    Number.isFinite(rawTableRadius) && rawTableRadius > 0
      ? Math.max(4, Math.min(48, Math.floor(rawTableRadius)))
      : 48;

  const firstAttempt = await api.actions.craft({
    itemName,
    count,
    autoExpandBase,
  });

  if (isActionOk(firstAttempt)) {
    return {
      ok: true,
      outcome: 'success',
      itemName,
      craftedCount: firstAttempt?.craftedCount ?? count,
      usedTable: Boolean(firstAttempt?.usedTable),
    };
  }

  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
  }

  const needsTable = firstAttempt?.reason === 'needs_crafting_table';
  if (!needsTable) {
    return {
      ok: false,
      outcome: 'failure',
      reason: firstAttempt?.reason ?? 'craft_failed',
      itemName,
      missing: firstAttempt?.missing ?? null,
      detail: firstAttempt?.detail ?? null,
    };
  }

  let tablePos = null;
  let reusedExisting = false;
  let reusedMeta = null;
  let placedTempTable = null;
  let tableCraftFailure = null;
  let tablePlaceFailure = null;

  const existingSearch = await findReachableExistingTable(api, tableSearchRadius);
  if (existingSearch.aborted || api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
  }
  if (existingSearch.fatalMoveFailure) {
    return {
      ok: false,
      outcome: 'failure',
      reason: existingSearch.fatalMoveFailure.reason,
      itemName,
      tablePos: existingSearch.fatalMoveFailure.tablePos,
    };
  }
  const keepTempUtility = params?.keepTempUtility === true;
  if (existingSearch.found && existingSearch.position) {
    tablePos = existingSearch.position;
    reusedExisting = true;
    reusedMeta = existingSearch;
  } else if (existingSearch.hadNearbyUnreachable && !autoPlaceTable) {
    return {
      ok: false,
      outcome: 'failure',
      reason: existingSearch.lastMoveFailure?.reason ?? 'cannot_reach_crafting_table',
      itemName,
      tablePos: existingSearch.lastMoveFailure?.tablePos ?? null,
    };
  }

  if (!tablePos && autoPlaceTable) {
    let hasTable = false;
    if (typeof api.sense.inventory === 'function') {
      const inv = await api.sense.inventory({ tableSearchRadius });
      hasTable = Boolean(inv?.items?.some((it) => it && it.name === 'crafting_table' && it.count > 0));
    }
    if (!hasTable && itemName !== 'crafting_table') {
      const craftTableRes = await api.actions.craft({
        itemName: 'crafting_table',
        count: 1,
        autoExpandBase: true,
      });
      if (isActionOk(craftTableRes)) {
        hasTable = true;
      } else {
        tableCraftFailure = {
          reason: craftTableRes?.reason ?? 'cannot_craft_crafting_table',
          missing: craftTableRes?.missing ?? null,
          detail: craftTableRes?.detail ?? null,
        };
      }
    }
    if (api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
    }
    if (hasTable && typeof api.sense.findSafeSpot === 'function') {
      const vitals = await api.sense.vitals();
      const around = vitals?.position;
      const spot = around
        ? await api.sense.findSafeSpot({
          around,
          minRadius: 1,
          maxRadius: 3,
          avoidSelfRadius: 1.2,
          maxYDelta: 2,
          seed: 3,
          requireAirFeet: true,
        })
        : null;
      if (spot?.found && spot.position) {
        const moveSpot = await moveNearIfNeeded(api, spot.position, 2.5, 10000);
        if (api.aborted) {
          return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
        }
        if (isActionOk(moveSpot)) {
          const placeRes = await api.actions.place({
            position: spot.position,
            itemName: 'crafting_table',
          });
          if (isActionOk(placeRes)) {
            tablePos = placeRes?.position ?? spot.position;
            placedTempTable = { position: tablePos, kind: 'crafting_table' };
          } else {
            tablePlaceFailure = {
              reason: placeRes?.reason ?? 'place_table_failed',
              detail: placeRes?.detail ?? null,
            };
          }
        } else {
          tablePlaceFailure = {
            reason: moveSpot?.reason ?? 'move_failed_for_table',
            detail: moveSpot?.detail ?? null,
          };
        }
      } else if (hasTable) {
        tablePlaceFailure = {
          reason: 'no_safe_spot_for_table',
          detail: '附近没有可放置工作台的安全平地',
        };
      }
    }
  }

  if (!tablePos) {
    if (tablePlaceFailure !== null) {
      return {
        ok: false,
        outcome: 'failure',
        reason: tablePlaceFailure.reason,
        itemName,
        detail: tablePlaceFailure.detail ?? '工作台放置失败',
      };
    }
    if (tableCraftFailure !== null && tableCraftFailure.reason !== 'missing_ingredients') {
      return {
        ok: false,
        outcome: 'failure',
        reason: tableCraftFailure.reason,
        itemName,
        missing: tableCraftFailure.missing ?? null,
        detail: tableCraftFailure.detail ?? null,
      };
    }
    return {
      ok: false,
      outcome: 'failure',
      reason: 'needs_crafting_table',
      itemName,
      detail: '需要工作台但附近没有且无法自动放置',
    };
  }

  let result = null;
  try {
    if (!reusedExisting) {
      const moveTable = await moveNearIfNeeded(api, tablePos, 2.5, 12000);
      if (api.aborted) {
        result = { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
        return result;
      }
      if (!isActionOk(moveTable)) {
        result = {
          ok: false,
          outcome: 'failure',
          reason: moveTable?.reason ?? 'cannot_reach_crafting_table',
          itemName,
          tablePos,
        };
        return result;
      }
    }

    const secondAttempt = await api.actions.craft({
      itemName,
      count,
      autoExpandBase,
      tablePos,
    });

    if (api.aborted) {
      result = { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
      return result;
    }

    if (isActionOk(secondAttempt)) {
      result = {
        ok: true,
        outcome: 'success',
        itemName,
        craftedCount: secondAttempt?.craftedCount ?? count,
        usedTable: true,
        tablePos,
        reusedTable: reusedExisting,
        isFixedBase: Boolean(reusedMeta?.isFixedBase),
        ...(reusedMeta?.source ? { utilitySource: reusedMeta.source } : {}),
      };
      return result;
    }

    result = {
      ok: false,
      outcome: 'failure',
      reason: secondAttempt?.reason ?? 'craft_failed',
      itemName,
      tablePos,
      missing: secondAttempt?.missing ?? null,
      detail: secondAttempt?.detail ?? null,
    };
    return result;
  } finally {
    if (placedTempTable && !keepTempUtility) {
      const rec = await safeReclaimTempTable(api, placedTempTable);
      if (result && typeof result === 'object' && result.outcome !== 'aborted') {
        result.reclaimedUtility = Boolean(rec?.reclaimed);
      }
    }
  }
}
