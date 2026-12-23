export const meta = {
  name: 'collect_drops',
  description: '拾取附近指定或全部地面掉落物，遇敌对生物近身则安全中止并避开不可达目标。',
  params: {
    itemName: {
      type: 'string',
      default: '',
      description: '仅拾取指定物品名；留空则拾取最近掉落物',
    },
    maxItems: {
      type: 'number',
      default: 8,
      description: '单次最多拾取掉落物堆数（1–32，默认 8）',
    },
    maxDistance: {
      type: 'number',
      default: 16,
      description: '掉落物搜索半径（格，2–32，默认 16）',
    },
    safeHostileRadius: {
      type: 'number',
      default: 0,
      description: '可选：敌对生物安全避让半径（格，默认 0 不阻拦，传正数则避开近距敌怪）',
    },
  },
};

const NON_STACKABLE_SUFFIXES = [
  '_sword',
  '_pickaxe',
  '_axe',
  '_shovel',
  '_hoe',
  '_helmet',
  '_chestplate',
  '_leggings',
  '_boots',
  '_bed',
  '_boat',
  '_chest_boat',
];

const NON_STACKABLE_EXACT = {
  shield: true,
  bow: true,
  crossbow: true,
  trident: true,
  fishing_rod: true,
  flint_and_steel: true,
  shears: true,
  elytra: true,
  mace: true,
  totem_of_undying: true,
  spyglass: true,
  brush: true,
  goat_horn: true,
  cake: true,
  potion: true,
  splash_potion: true,
  lingering_potion: true,
  water_bucket: true,
  lava_bucket: true,
  milk_bucket: true,
  powder_snow_bucket: true,
  axolotl_bucket: true,
  cod_bucket: true,
  salmon_bucket: true,
  pufferfish_bucket: true,
  tropical_fish_bucket: true,
  tadpole_bucket: true,
  minecart: true,
  chest_minecart: true,
  furnace_minecart: true,
  hopper_minecart: true,
  tnt_minecart: true,
  saddle: true,
  wolf_armor: true,
  carrot_on_a_stick: true,
  warped_fungus_on_a_stick: true,
  enchanted_book: true,
};

const STACK_16_EXACT = {
  egg: true,
  ender_pearl: true,
  snowball: true,
  honey_bottle: true,
  bucket: true,
  armor_stand: true,
  writable_book: true,
  written_book: true,
};

const STACK_16_SUFFIXES = ['_sign', '_hanging_sign', '_banner'];

function dist3(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function isInsideDeathDropZone(social, pos) {
  if (!pos || !Array.isArray(social?.deathDropExclusionZones)) return false;
  const now =
    typeof social?.nowMs === 'number' && Number.isFinite(social.nowMs)
      ? social.nowMs
      : Date.now();
  for (let i = 0; i < social.deathDropExclusionZones.length; i += 1) {
    const z = social.deathDropExclusionZones[i];
    if (!z || typeof z.x !== 'number' || typeof z.y !== 'number' || typeof z.z !== 'number') continue;
    if (typeof z.expiresAtMs === 'number' && z.expiresAtMs <= now) continue;
    const radius = typeof z.radius === 'number' && Number.isFinite(z.radius) && z.radius > 0 ? z.radius : 6;
    if (dist3(pos, z) <= radius + 0.25) return true;
  }
  return false;
}

async function findNextDrop(api, itemName, maxDistance, failedHandles, allowDeathDrops = false) {
  let social = null;
  if (!allowDeathDrops && typeof api.sense?.socialContext === 'function') {
    try {
      social = await api.sense.socialContext({ maxDistance: Math.max(24, maxDistance) });
    } catch {
      social = null;
    }
    if (api.aborted) return { found: false };
  }

  const direct = await api.sense.findEntity({
    kind: 'item',
    ...(itemName ? { name: itemName } : {}),
    maxDistance,
  });
  if (direct?.found && !failedHandles[direct.handle] && (allowDeathDrops || !isInsideDeathDropZone(social, direct.position))) {
    return direct;
  }

  const obs = await api.sense.observe({ radius: maxDistance, includeBlocks: false });
  const entities = Array.isArray(obs?.entities) ? obs.entities : [];
  const vitals = await api.sense.vitals();
  const selfPos = vitals?.position;
  let best = null;
  let bestScore = Infinity;

  for (let i = 0; i < entities.length; i += 1) {
    const e = entities[i];
    if (!e || e.category !== 'item') continue;
    if (failedHandles[e.handle]) continue;
    if (itemName && e.itemName !== itemName && e.name !== itemName) continue;
    if (!allowDeathDrops && isInsideDeathDropZone(social, e.position)) continue;
    const d = typeof e.distance === 'number'
      ? e.distance
      : (selfPos && e.position ? dist3(selfPos, e.position) : 0);
    if (d > maxDistance) continue;
    const dy = selfPos && e.position ? Math.abs(e.position.y - selfPos.y) : 0;
    const score = d + (dy > 3 ? 100 + dy * 4 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = {
        found: true,
        handle: e.handle,
        name: e.name,
        itemName: e.itemName ?? null,
        itemCount: e.itemCount ?? null,
        position: e.position,
        distance: d,
      };
    }
  }
  return best ?? { found: false };
}

async function stillHasHandle(api, handle, maxDistance) {
  const obs = await api.sense.observe({ radius: maxDistance, includeBlocks: false });
  const entities = Array.isArray(obs?.entities) ? obs.entities : [];
  for (let i = 0; i < entities.length; i += 1) {
    if (entities[i]?.handle === handle) return true;
  }
  return false;
}

function isActionOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

function normalizeDropApproachPosition(pos) {
  const fracY = pos.y - Math.floor(pos.y);
  // 兼容雪层 / 半砖 / 耕地 / 斜坡掉落物的轻微浮高，对齐到可行走落脚高度
  const normY = fracY > 0.01 && fracY < 0.9 ? Math.floor(pos.y) : pos.y;
  return { x: pos.x, y: normY, z: pos.z };
}

function getMaxStackSize(itemName) {
  if (!itemName) return 1;
  if (NON_STACKABLE_EXACT[itemName] || itemName.startsWith('music_disc_')) return 1;
  for (let i = 0; i < NON_STACKABLE_SUFFIXES.length; i += 1) {
    if (itemName.endsWith(NON_STACKABLE_SUFFIXES[i])) return 1;
  }
  if (STACK_16_EXACT[itemName]) return 16;
  for (let i = 0; i < STACK_16_SUFFIXES.length; i += 1) {
    if (itemName.endsWith(STACK_16_SUFFIXES[i])) return 16;
  }
  return 64;
}

async function readInventorySnapshot(api, targetItemName) {
  if (typeof api.sense.inventory !== 'function') return null;
  try {
    const inv = await api.sense.inventory();
    if (!inv?.readable || !Array.isArray(inv.items)) return null;
    let allCount = 0;
    let targetCount = 0;
    const hasPartialMap = Boolean(inv.partialSlotRooms && typeof inv.partialSlotRooms === 'object');
    let stackRoom = 0;
    if (hasPartialMap && targetItemName) {
      stackRoom = typeof inv.partialSlotRooms[targetItemName] === 'number'
        ? Math.max(0, inv.partialSlotRooms[targetItemName])
        : 0;
    }
    const maxStack = targetItemName ? getMaxStackSize(targetItemName) : 0;
    for (let i = 0; i < inv.items.length; i += 1) {
      const it = inv.items[i];
      if (!it || typeof it.count !== 'number') continue;
      allCount += it.count;
      if (targetItemName && it.name === targetItemName) {
        targetCount += it.count;
        if (!hasPartialMap && maxStack > 1 && it.count < maxStack) {
          stackRoom += maxStack - it.count;
        }
      }
    }
    return {
      emptySlots: typeof inv.emptySlots === 'number' ? inv.emptySlots : null,
      allCount,
      targetCount,
      canStackTarget: stackRoom > 0,
    };
  } catch {
    return null;
  }
}

function hasInventoryDelta(before, after, targetItemName) {
  if (!before || !after) return false;
  if (targetItemName) {
    return after.targetCount > before.targetCount;
  }
  return after.allCount > before.allCount;
}

async function waitForDropPickupOrDelta(
  api,
  handle,
  targetItemName,
  maxDistance,
  invBefore,
  sliceDurations,
) {
  for (let i = 0; i < sliceDurations.length; i += 1) {
    const slept = await api.sleep(sliceDurations[i]);
    if (!slept || api.aborted) {
      return { aborted: true, pickedUp: false, stillPresent: true };
    }
    const stillThere = await stillHasHandle(api, handle, maxDistance);
    const invNow = await readInventorySnapshot(api, targetItemName);
    const gotDelta = hasInventoryDelta(invBefore, invNow, targetItemName);
    if (!stillThere) {
      return { aborted: false, pickedUp: true, stillPresent: false };
    }
    if (gotDelta) {
      // 目标数量增长但句柄暂时还在：短暂再等 120ms 确认实体消失；若仍在则不把误捡旁物算作目标完成
      const settle = await api.sleep(120);
      if (!settle || api.aborted) {
        return { aborted: true, pickedUp: false, stillPresent: true };
      }
      const stillAfterSettle = await stillHasHandle(api, handle, maxDistance);
      if (!stillAfterSettle) {
        return { aborted: false, pickedUp: true, stillPresent: false };
      }
    }
  }
  return { aborted: false, pickedUp: false, stillPresent: true };
}

async function chooseNudgeTarget(api, drop, selfPos) {
  const base = normalizeDropApproachPosition(drop.position);
  const dx = drop.position.x - selfPos.x;
  const dz = drop.position.z - selfPos.z;
  const horiz = Math.sqrt(dx * dx + dz * dz);
  const dirX = horiz >= 0.08 ? dx / horiz : 0.85;
  const dirZ = horiz >= 0.08 ? dz / horiz : 0.52;

  const candidate = {
    x: Number((base.x + dirX * 0.45).toFixed(2)),
    y: base.y,
    z: Number((base.z + dirZ * 0.45).toFixed(2)),
  };

  if (typeof api.sense.findSafeSpot === 'function') {
    const safe = await api.sense.findSafeSpot({
      around: selfPos,
      minRadius: 1.0,
      maxRadius: 2.5,
      avoidSelfRadius: 0.5,
      requireAirFeet: true,
    });
    if (safe?.found && safe.position && dist3(safe.position, drop.position) <= 1.25) {
      return safe.position;
    }
  }
  return candidate;
}

async function tryBoundedLateralNudge(api, drop, itemName, maxDistance, invBefore) {
  const targetName = drop.itemName ?? itemName;
  const invNow = await readInventorySnapshot(api, targetName);
  if (invNow && invNow.emptySlots === 0 && !invNow.canStackTarget) {
    return { aborted: false, pickedUp: false, stillPresent: true };
  }
  const vitals = await api.sense.vitals();
  const selfPos = vitals?.position;
  if (!selfPos || typeof selfPos.x !== 'number' || typeof selfPos.z !== 'number') {
    return { aborted: false, pickedUp: false, stillPresent: true };
  }
  const horiz = Math.hypot(drop.position.x - selfPos.x, drop.position.z - selfPos.z);
  const dy = Math.abs(drop.position.y - selfPos.y);
  // 仅在实体确实已走到掉落物附近（<= 2.2 格）却未触发吸附时执行单次微调
  if (horiz > 2.2 || dy > 1.8) {
    return { aborted: false, pickedUp: false, stillPresent: true };
  }

  const nudgePos = await chooseNudgeTarget(api, drop, selfPos);
  if (api.aborted) {
    return { aborted: true, pickedUp: false, stillPresent: true };
  }

  let nudgeMoveRes;
  try {
    nudgeMoveRes = await api.actions.moveNear({
      position: nudgePos,
      distance: 0.5,
      verticalTolerance: 1.5,
      timeoutMs: 2500,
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
  if (api.aborted) {
    return { aborted: true, pickedUp: false, stillPresent: true };
  }
  if (!isActionOk(nudgeMoveRes)) {
    return { aborted: false, pickedUp: false, stillPresent: true };
  }

  return await waitForDropPickupOrDelta(
    api,
    drop.handle,
    targetName,
    maxDistance,
    invBefore,
    [150, 150],
  );
}

async function canStackItemInFullInventory(inv, targetName) {
  if (!targetName) return false;
  if (inv.partialSlotRooms && typeof inv.partialSlotRooms === 'object') {
    const room = inv.partialSlotRooms[targetName];
    return typeof room === 'number' && room > 0;
  }
  const maxStack = getMaxStackSize(targetName);
  if (maxStack <= 1 || !Array.isArray(inv.items)) return false;
  for (let i = 0; i < inv.items.length; i += 1) {
    const it = inv.items[i];
    if (it && it.name === targetName && typeof it.count === 'number' && it.count < maxStack) {
      return true;
    }
  }
  return false;
}

async function checkFullInventoryFastFail(api, itemName, maxDistance, failedHandles, allowDeathDrops) {
  if (typeof api.sense.inventory !== 'function') return { fullBlocked: false };
  const inv = await api.sense.inventory();
  if (!inv?.readable || inv.emptySlots !== 0) return { fullBlocked: false };

  let social = null;
  if (!allowDeathDrops && typeof api.sense?.socialContext === 'function') {
    try {
      social = await api.sense.socialContext({ maxDistance: Math.max(24, maxDistance) });
    } catch {
      social = null;
    }
    if (api.aborted) return { aborted: true };
  }

  const obs = await api.sense.observe({ radius: maxDistance, includeBlocks: false });
  if (api.aborted) return { aborted: true };
  const entities = Array.isArray(obs?.entities) ? obs.entities : [];
  let candidateCount = 0;
  for (let i = 0; i < entities.length; i += 1) {
    const e = entities[i];
    if (!e || e.category !== 'item') continue;
    if (failedHandles[e.handle]) continue;
    const dropName = e.itemName ?? e.name ?? '';
    if (itemName && dropName !== itemName) continue;
    if (!allowDeathDrops && isInsideDeathDropZone(social, e.position)) continue;
    if (typeof e.distance === 'number' && e.distance > maxDistance) continue;
    candidateCount += 1;
    const targetName = e.itemName ?? itemName ?? dropName;
    if (await canStackItemInFullInventory(inv, targetName)) {
      return { fullBlocked: false };
    }
  }
  if (candidateCount > 0) {
    return { fullBlocked: true, candidateCount };
  }
  return { fullBlocked: false };
}

export async function run(api, params) {
  const itemName = typeof params?.itemName === 'string' && params.itemName.trim()
    ? params.itemName.trim()
    : '';
  const maxItems = Math.max(1, Math.min(32, Math.floor(Number(params?.maxTargets ?? params?.maxItems) || 8)));
  const maxDistance = Math.max(2, Math.min(32, Number(params?.radius ?? params?.maxDistance) || 16));
  const allowDeathDrops = params?.allowDeathDrops === true || Boolean(itemName);
  const rawSafeRadius = params?.safeHostileRadius;
  const safeHostileRadius = typeof rawSafeRadius === 'number' && Number.isFinite(rawSafeRadius)
    ? (rawSafeRadius <= 0 ? 0 : Math.min(16, rawSafeRadius))
    : 0;

  const failedHandles = {};
  const pickedItems = [];
  let collected = 0;
  let pickupBlockedCount = 0;
  let moveFailedCount = 0;
  let skippedFullCount = 0;
  let lastMoveFailReason = '';
  let stopReason = 'completed';

  while (collected < maxItems) {
    if (api.aborted) {
      return {
        ok: false,
        outcome: 'aborted',
        reason: 'aborted',
        collected,
        pickedItems,
      };
    }

    if (safeHostileRadius > 0) {
      const hostile = await api.sense.findEntity({
        category: 'hostileMob',
        maxDistance: safeHostileRadius,
      });
      if (hostile?.found) {
        return {
          ok: collected > 0,
          outcome: collected > 0 ? 'partial' : 'aborted',
          status: collected > 0 ? 'partial' : 'hostile-nearby',
          reason: 'hostile_nearby',
          collected,
          pickedItems,
          hostile: hostile.name,
        };
      }
    }

    const fullFast = await checkFullInventoryFastFail(
      api,
      itemName,
      maxDistance,
      failedHandles,
      allowDeathDrops,
    );
    if (fullFast.aborted || api.aborted) {
      return {
        ok: false,
        outcome: 'aborted',
        reason: 'aborted',
        collected,
        pickedItems,
      };
    }
    if (fullFast.fullBlocked) {
      stopReason = 'inventory_full';
      skippedFullCount = Math.max(skippedFullCount, fullFast.candidateCount ?? 1);
      break;
    }

    const drop = await findNextDrop(api, itemName, maxDistance, failedHandles, allowDeathDrops);
    if (!drop?.found || !drop.position) {
      if (collected > 0) {
        stopReason = 'all_collected';
      } else if (skippedFullCount > 0) {
        stopReason = 'inventory_full';
      } else if (pickupBlockedCount > 0) {
        stopReason = 'pickup_blocked';
      } else if (moveFailedCount > 0) {
        stopReason = lastMoveFailReason || 'no_path';
      } else {
        stopReason = 'no_drops_nearby';
      }
      break;
    }

    const targetItemName = drop.itemName ?? itemName;
    const invBefore = await readInventorySnapshot(api, targetItemName);
    if (invBefore && invBefore.emptySlots === 0 && !invBefore.canStackTarget) {
      skippedFullCount += 1;
      if (drop.handle) failedHandles[drop.handle] = true;
      continue;
    }

    const approachPos = normalizeDropApproachPosition(drop.position);
    let moveRes;
    try {
      moveRes = await api.actions.moveNear({
        position: approachPos,
        distance: 0.6,
        verticalTolerance: 1.5,
        timeoutMs: 8000,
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

    if (api.aborted) {
      return {
        ok: false,
        outcome: 'aborted',
        reason: 'aborted',
        collected,
        pickedItems,
      };
    }

    if (!isActionOk(moveRes)) {
      failedHandles[drop.handle] = true;
      moveFailedCount += 1;
      const mvReason =
        typeof moveRes?.reason === 'string' && moveRes.reason.trim() ? moveRes.reason.trim() : 'no_path';
      lastMoveFailReason = mvReason;
      continue;
    }

    let pickupSettled = await waitForDropPickupOrDelta(
      api,
      drop.handle,
      targetItemName,
      maxDistance,
      invBefore,
      [140, 140, 140],
    );
    if (pickupSettled.aborted || api.aborted) {
      return {
        ok: false,
        outcome: 'aborted',
        reason: 'aborted',
        collected,
        pickedItems,
      };
    }

    if (!pickupSettled.pickedUp) {
      const nudged = await tryBoundedLateralNudge(
        api,
        drop,
        itemName,
        maxDistance,
        invBefore,
      );
      if (nudged.aborted || api.aborted) {
        return {
          ok: false,
          outcome: 'aborted',
          reason: 'aborted',
          collected,
          pickedItems,
        };
      }
      if (nudged.pickedUp) {
        pickupSettled = nudged;
      }
    }

    if (pickupSettled.pickedUp) {
      collected += 1;
      pickedItems.push({
        itemName: drop.itemName ?? drop.name,
        count: drop.itemCount ?? 1,
      });
    } else {
      // 未被拾取（背包满/不可叠加/位置偏离），记录句柄避免死循环
      failedHandles[drop.handle] = true;
      pickupBlockedCount += 1;
    }
  }

  const failedAny = Object.keys(failedHandles).length > 0;
  const status = collected > 0
    ? ((stopReason === 'inventory_full' || failedAny) ? 'partial' : 'collected')
    : (stopReason === 'no_drops_nearby'
      ? 'no-drops'
      : (pickupBlockedCount > 0 || stopReason === 'inventory_full' ? 'pickup-blocked' : 'unreachable'));

  return {
    ok: collected > 0 || stopReason === 'no_drops_nearby',
    outcome: collected > 0
      ? ((stopReason === 'inventory_full' || failedAny) ? 'partial' : 'success')
      : (stopReason === 'no_drops_nearby' ? 'success' : 'failure'),
    status,
    reason: stopReason,
    ...(stopReason === 'inventory_full'
      ? { detail: '背包已满且附近掉落物无法继续堆叠，先存箱或整理背包后再拾取' }
      : collected === 0 && moveFailedCount > 0
        ? { detail: '附近掉落物被墙体或落差阻挡暂不可达，建议先脱困或移位后再拾取，勿原地重复调用 collect_drops' }
        : {}),
    collected,
    pickedItems,
    skippedCount: Object.keys(failedHandles).length,
  };
}
