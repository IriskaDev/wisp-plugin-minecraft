export const meta = {
  name: 'ensure_tools',
  description: '按熟练玩家阶梯自动合成并升级基础工具武器（木镐 -> 石镐 -> 石剑 -> 石斧 -> 石铲 -> 铁镐与盾牌），并在完成后手持最佳镐及副手装备盾牌。',
  params: {
    maxUpgrades: {
      type: 'number',
      default: 8,
      description: '单次最多连续合成或升级的工具/装备件数（1–8，默认 8）',
    },
    equipBestPickaxe: {
      type: 'boolean',
      default: true,
      description: '完成后是否自动将最高阶可用镐装备到主手',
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

function inferToolMeta(itemName) {
  if (itemName === 'shield') {
    return { tier: 'iron', category: 'other' };
  }
  const idx = itemName.indexOf('_');
  if (idx > 0) {
    const rawTier = itemName.slice(0, idx);
    const tier = rawTier === 'wooden' ? 'wood' : rawTier;
    const category = itemName.slice(idx + 1);
    return { tier, category };
  }
  return { tier: 'stone', category: 'other' };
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
      return { fatalMoveFailure: { reason } };
    }
    if (typeof reportedDist === 'number') {
      if (reportedDist <= 16) hadNearbyUnreachable = true;
    } else if (typeof api.sense.vitals === 'function') {
      const vNow = await api.sense.vitals();
      if (vNow?.position && dist3(vNow.position, candPos) <= 16) {
        hadNearbyUnreachable = true;
      }
    }
    lastMoveFailure = { reason };
    return { matched: false };
  };

  if (typeof api.sense.findUtilityBlock === 'function') {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await api.sense.findUtilityBlock({
        kind: 'crafting_table',
        maxDistance,
        includeBaseAnchor: true,
        ...(excludePositions.length > 0 ? { excludePositions } : {}),
      });
      if (api.aborted) {
        return { aborted: true };
      }
      if (!existing?.found || !existing.position) {
        break;
      }
      const probe = await tryCandidate(
        existing.position,
        existing.isFixedBase,
        existing.source,
        existing.distance,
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

async function resolveTablePosition(api, plan, tableState, tableSearchRadius = 48) {
  if (tableState.existingTablePos) {
    return {
      ok: true,
      position: tableState.existingTablePos,
      reused: true,
      isFixedBase: Boolean(tableState.existingTableMeta?.isFixedBase),
    };
  }
  if (tableState.tempPlacedTable?.position) {
    return {
      ok: true,
      position: tableState.tempPlacedTable.position,
      reused: false,
      isFixedBase: false,
    };
  }

  const existingSearch = await findReachableExistingTable(api, tableSearchRadius);
  if (existingSearch.aborted || api.aborted) {
    return { ok: false, reason: 'aborted' };
  }
  if (existingSearch.fatalMoveFailure) {
    return { ok: false, reason: existingSearch.fatalMoveFailure.reason };
  }
  if (existingSearch.found && existingSearch.position) {
    tableState.existingTablePos = existingSearch.position;
    tableState.existingTableMeta = existingSearch;
    return {
      ok: true,
      position: existingSearch.position,
      reused: true,
      isFixedBase: Boolean(existingSearch.isFixedBase),
    };
  }
  if (existingSearch.hadNearbyUnreachable && !autoPlaceTable) {
    return {
      ok: false,
      reason: existingSearch.lastMoveFailure?.reason ?? 'cannot_reach_crafting_table',
    };
  }

  if (!plan?.hasCraftingTableInInventory) {
    const craftTable = await api.actions.craft({
      itemName: 'crafting_table',
      count: 1,
      autoExpandBase: true,
    });
    if (!isActionOk(craftTable)) {
      return {
        ok: false,
        reason: craftTable?.reason ?? 'cannot_craft_crafting_table',
        missing: craftTable?.missing ?? null,
      };
    }
  }

  if (api.aborted) {
    return { ok: false, reason: 'aborted' };
  }

  if (typeof api.sense.findSafeSpot !== 'function') {
    return { ok: false, reason: 'safe_spot_unavailable' };
  }

  const vitals = await api.sense.vitals();
  const around = vitals?.position;
  const spot = around
    ? await api.sense.findSafeSpot({
      around,
      minRadius: 1,
      maxRadius: 3,
      avoidSelfRadius: 1.2,
      maxYDelta: 2,
      seed: 4,
      requireAirFeet: true,
    })
    : null;
  if (!spot?.found || !spot.position) {
    return { ok: false, reason: 'no_safe_spot_for_table' };
  }

  const moveSpot = await moveNearIfNeeded(api, spot.position, 2.5, 10000);
  if (api.aborted) {
    return { ok: false, reason: 'aborted' };
  }
  if (!isActionOk(moveSpot)) {
    return { ok: false, reason: moveSpot?.reason ?? 'move_failed_for_table' };
  }

  const placed = await api.actions.place({
    position: spot.position,
    itemName: 'crafting_table',
  });
  if (!isActionOk(placed)) {
    return { ok: false, reason: placed?.reason ?? 'place_table_failed' };
  }
  const placedPos = placed?.position ?? spot.position;
  tableState.tempPlacedTable = { position: placedPos, kind: 'crafting_table' };
  return { ok: true, position: placedPos, reused: false, isFixedBase: false };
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
          ? `[ensure_tools] 已自动回收野外临时工作台 @(${Math.floor(tempTable.position.x)}, ${Math.floor(tempTable.position.y)}, ${Math.floor(tempTable.position.z)})`
          : `[ensure_tools] 跳过回收临时工作台：${rec?.reason ?? 'reclaim_skipped'}`,
      );
    }
    return { reclaimed: ok, reason: ok ? null : (rec?.reason ?? 'reclaim_failed') };
  } catch {
    return { reclaimed: false, reason: 'reclaim_error' };
  }
}

function selectBestUsablePickaxe(tools, allowLowDurability = false) {
  if (!Array.isArray(tools)) return null;
  let best = null;
  let fallbackLow = null;
  for (let i = 0; i < tools.length; i += 1) {
    const t = tools[i];
    if (!t || t.category !== 'pickaxe') continue;
    const lowDurability = t.remainingDurability !== null
      && t.remainingDurability !== undefined
      && t.remainingDurability <= 3
      && (t.tier === 'iron' || t.tier === 'diamond' || t.tier === 'netherite' || t.enchanted);
    if (lowDurability && !allowLowDurability) {
      if (!fallbackLow || t.miningLevel > fallbackLow.miningLevel) fallbackLow = t;
      continue;
    }
    if (!best || t.miningLevel > best.miningLevel) {
      best = t;
    }
  }
  return best ?? fallbackLow;
}

export async function run(api, params) {
  if (typeof api.sense.inventory !== 'function' || typeof api.actions.craft !== 'function') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'primitives_unavailable',
    };
  }

  const rawMaxUpgrades = Number(params?.maxUpgrades);
  const maxUpgrades = Number.isFinite(rawMaxUpgrades) && rawMaxUpgrades >= 0
    ? Math.min(8, Math.floor(rawMaxUpgrades))
    : 8;
  const equipBestPickaxe = params?.equipBestPickaxe !== false;
  const rawTableRadius = Number(params?.tableSearchRadius);
  const tableSearchRadius =
    Number.isFinite(rawTableRadius) && rawTableRadius > 0
      ? Math.max(4, Math.min(48, Math.floor(rawTableRadius)))
      : 48;
  const invTableRadius = Math.max(14, Math.min(48, tableSearchRadius));

  const crafted = [];
  let lastMissing = null;
  let lastFailure = null;
  let abortedInLoop = false;
  let reclaimedUtility = null;
  const tableState = {
    tempPlacedTable: null,
    existingTablePos: null,
    existingTableMeta: null,
  };

  try {
    for (let step = 0; step < maxUpgrades; step += 1) {
      if (api.aborted) {
        abortedInLoop = true;
        break;
      }

      const inv = await api.sense.inventory({ tableSearchRadius: invTableRadius });
      if (!inv || !inv.readable) {
        lastFailure = { reason: 'inventory_unreadable' };
        break;
      }

      let plan = inv.recommendedToolUpgrade;
      if (!plan || plan.action === 'up_to_date') {
        break;
      }
      if (plan.action === 'need_materials') {
        const onlyNeedsTableWood =
          Array.isArray(plan.missing) &&
          plan.missing.length === 1 &&
          plan.missing[0]?.item === 'planks_or_logs_for_table';
        if (onlyNeedsTableWood) {
          const tableProbe = await resolveTablePosition(api, { hasCraftingTableInInventory: false }, tableState, tableSearchRadius);
          if (api.aborted || tableProbe.reason === 'aborted') {
            abortedInLoop = true;
            break;
          }
          if (tableProbe.ok && tableProbe.position) {
            const inferred = inferToolMeta(plan.targetItem);
            plan = {
              action: 'craft_tool',
              targetItem: plan.targetItem,
              tier: inferred.tier,
              category: inferred.category,
              needsCraftingTable: true,
              hasCraftingTableInInventory: false,
            };
          } else {
            lastMissing = plan;
            break;
          }
        } else {
          lastMissing = plan;
          break;
        }
      }
      if (plan.action !== 'craft_tool') {
        break;
      }

      let craftRes;
      if (!plan.needsCraftingTable) {
        craftRes = await api.actions.craft({
          itemName: plan.targetItem,
          count: 1,
          autoExpandBase: true,
        });
      } else {
        const tableRes = await resolveTablePosition(api, plan, tableState, tableSearchRadius);
        if (api.aborted || tableRes.reason === 'aborted') {
          abortedInLoop = true;
          break;
        }
        if (!tableRes.ok) {
          lastFailure = {
            reason: tableRes.reason ?? 'needs_crafting_table',
            targetItem: plan.targetItem,
            missing: tableRes.missing ?? null,
          };
          break;
        }
        const moveTable = await moveNearIfNeeded(api, tableRes.position, 2.5, 14000);
        if (api.aborted) {
          abortedInLoop = true;
          break;
        }
        if (!isActionOk(moveTable)) {
          lastFailure = {
            reason: moveTable?.reason ?? 'cannot_reach_crafting_table',
            targetItem: plan.targetItem,
          };
          break;
        }
        craftRes = await api.actions.craft({
          itemName: plan.targetItem,
          count: 1,
          autoExpandBase: true,
          tablePos: tableRes.position,
        });
      }

      if (isActionOk(craftRes)) {
        crafted.push({
          itemName: plan.targetItem,
          tier: plan.tier,
          category: plan.category,
        });
      } else {
        if (craftRes?.reason === 'invalid_crafting_table') {
          tableState.existingTablePos = null;
          tableState.existingTableMeta = null;
        }
        lastFailure = {
          reason: craftRes?.reason ?? 'craft_failed',
          targetItem: plan.targetItem,
          missing: craftRes?.missing ?? null,
          detail: craftRes?.detail ?? null,
        };
        break;
      }
    }
  } finally {
    if (tableState.tempPlacedTable && params?.keepTempUtility !== true) {
      const rec = await safeReclaimTempTable(api, tableState.tempPlacedTable);
      if (!api.aborted) {
        reclaimedUtility = Boolean(rec?.reclaimed);
      }
    }
  }

  if (abortedInLoop || api.aborted) {
    return { ok: crafted.length > 0, outcome: 'aborted', reason: 'aborted', crafted };
  }

  const finalInv = await api.sense.inventory({ tableSearchRadius: invTableRadius });
  let equippedPickaxe = null;
  if (!api.aborted && equipBestPickaxe && finalInv?.readable) {
    const bestPick = selectBestUsablePickaxe(finalInv.tools, params?.allowLowDurability === true);
    if (bestPick) {
      const eq = await api.actions.equip({ itemName: bestPick.name, destination: 'hand' });
      if (isActionOk(eq)) {
        equippedPickaxe = bestPick.name;
      }
    }
  }

  let equippedShield = finalInv?.offHandItemName === 'shield';
  const offHandOccupied = Boolean(finalInv?.offHandItemName && finalInv.offHandItemName !== '');
  const wantEquipShield = params?.equipShield === true || (params?.equipShield !== false && !offHandOccupied);
  if (!api.aborted && finalInv?.readable && !equippedShield && wantEquipShield) {
    const hasShieldInBag =
      Array.isArray(finalInv.items) &&
      finalInv.items.some((it) => it && it.name === 'shield' && Number(it.count) > 0);
    if (hasShieldInBag && typeof api.actions.equip === 'function') {
      const eqShield = await api.actions.equip({ itemName: 'shield', destination: 'off-hand' });
      if (isActionOk(eqShield)) {
        equippedShield = true;
      }
    }
  }

  const currentTools = Array.isArray(finalInv?.tools)
    ? finalInv.tools.map((t) => t.name)
    : [];
  const nextRecommendation = finalInv?.recommendedToolUpgrade ?? null;
  const extraUtilityMeta = {
    ...(tableState.existingTablePos
      ? {
        reusedTable: true,
        isFixedBase: Boolean(tableState.existingTableMeta?.isFixedBase),
      }
      : {}),
    ...(reclaimedUtility !== null ? { reclaimedUtility } : {}),
  };

  if (crafted.length > 0) {
    return {
      ok: true,
      outcome: 'success',
      crafted,
      equippedPickaxe,
      equippedShield,
      currentTools,
      nextRecommendation,
      ...extraUtilityMeta,
    };
  }

  if (maxUpgrades === 0) {
    return {
      ok: true,
      outcome: 'success',
      reason: 'equip_only',
      crafted: [],
      equippedPickaxe,
      equippedShield,
      currentTools,
      nextRecommendation,
      ...extraUtilityMeta,
    };
  }

  if (nextRecommendation?.action === 'up_to_date') {
    return {
      ok: true,
      outcome: 'noop',
      reason: 'tools_up_to_date',
      crafted: [],
      equippedPickaxe,
      equippedShield,
      currentTools,
      ...extraUtilityMeta,
    };
  }

  if (lastMissing) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'missing_materials',
      targetItem: lastMissing.targetItem,
      missingSummary: lastMissing.missingSummary,
      missing: lastMissing.missing,
      equippedPickaxe,
      equippedShield,
      currentTools,
      detail: lastMissing.reason,
      ...extraUtilityMeta,
    };
  }

  return {
    ok: false,
    outcome: 'failure',
    reason: lastFailure?.reason ?? 'craft_failed',
    targetItem: lastFailure?.targetItem ?? null,
    missing: lastFailure?.missing ?? null,
    detail: lastFailure?.detail ?? null,
    equippedPickaxe,
    equippedShield,
    currentTools,
    ...extraUtilityMeta,
  };
}
