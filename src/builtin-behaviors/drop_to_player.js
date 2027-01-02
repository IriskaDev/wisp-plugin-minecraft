/**
 * 内置一次性 Task 脚本：走到指定玩家身边并把背包中指定物品丢递给对方。
 */

export const meta = {
  name: 'drop_to_player',
  description: '核对背包库存并走到玩家身边，转向对方安全递出指定数量物品。',
  params: {
    itemName: {
      type: 'string',
      required: true,
      description: '要递交的物品名称（如 oak_log / iron_pickaxe / bread）',
    },
    count: {
      type: 'number',
      default: 1,
      description: '期望递出的数量（1–64，默认 1）',
    },
    targetName: {
      type: 'string',
      default: '',
      description: '目标玩家名；留空则自动选择最近可见玩家',
    },
    maxDistance: {
      type: 'number',
      default: 24,
      description: '搜寻目标玩家的最大距离（格，2–32，默认 24）',
    },
    reachDistance: {
      type: 'number',
      default: 2.5,
      description: '递物前需靠近玩家的水平/空间距离（格，1.5–4，默认 2.5）',
    },
    allowOpenDoors: {
      type: 'boolean',
      default: true,
      description: '走近玩家途中遇挡路关门时是否允许受控开门（常规寻路默认不经过围栏/栅栏门）',
    },
    allowFenceGates: {
      type: 'boolean',
      default: false,
      description: '递物走近时是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
    },
  },
};

const CN_ITEM_ALIASES = {
  命名牌: 'name_tag',
  铁锭: 'iron_ingot',
  煤炭: 'coal',
  木炭: 'charcoal',
  圆石: 'cobblestone',
  钻石: 'diamond',
  面包: 'bread',
  火把: 'torch',
  骨头: 'bone',
  拴绳: 'lead',
  金锭: 'gold_ingot',
  绿宝石: 'emerald',
  生鳕鱼: 'cod',
  熟鳕鱼: 'cooked_cod',
  生鲑鱼: 'salmon',
  熟鲑鱼: 'cooked_salmon',
  原木: 'oak_log',
  铁头盔: 'iron_helmet',
  铁胸甲: 'iron_chestplate',
  铁护腿: 'iron_leggings',
  铁靴子: 'iron_boots',
  钻石头盔: 'diamond_helmet',
  钻石胸甲: 'diamond_chestplate',
  钻石护腿: 'diamond_leggings',
  钻石靴子: 'diamond_boots',
  下界合金头盔: 'netherite_helmet',
  下界合金胸甲: 'netherite_chestplate',
  下界合金护腿: 'netherite_leggings',
  下界合金靴子: 'netherite_boots',
  金头盔: 'golden_helmet',
  金胸甲: 'golden_chestplate',
  金护腿: 'golden_leggings',
  金靴子: 'golden_boots',
  皮革头盔: 'leather_helmet',
  皮革帽子: 'leather_helmet',
  皮革胸甲: 'leather_chestplate',
  皮革护腿: 'leather_leggings',
  皮革靴子: 'leather_boots',
  锁链头盔: 'chainmail_helmet',
  锁链胸甲: 'chainmail_chestplate',
  锁链护腿: 'chainmail_leggings',
  锁链靴子: 'chainmail_boots',
  海龟壳: 'turtle_helmet',
  鞘翅: 'elytra',
  盾牌: 'shield',
  铁镐: 'iron_pickaxe',
  铁剑: 'iron_sword',
  铁斧: 'iron_axe',
  铁铲: 'iron_shovel',
  钻石镐: 'diamond_pickaxe',
  钻石剑: 'diamond_sword',
  钓鱼竿: 'fishing_rod',
  剪刀: 'shears',
};

function normalizeItemName(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (Object.prototype.hasOwnProperty.call(CN_ITEM_ALIASES, trimmed)) {
    return CN_ITEM_ALIASES[trimmed];
  }
  const s = trimmed.toLowerCase();
  return s.startsWith('minecraft:') ? s.slice('minecraft:'.length) : s;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

async function isRelevantIronDoor(api, doorPos, doorDist, preferNear) {
  if (!doorPos) return false;
  let selfPos = null;
  if (typeof api.sense.vitals === 'function') {
    const v = await api.sense.vitals();
    if (v && v.position) selfPos = v.position;
  }
  const doorCenter = { x: doorPos.x + 0.5, y: doorPos.y, z: doorPos.z + 0.5 };
  if (selfPos && typeof selfPos.y === 'number' && Math.abs(doorPos.y - selfPos.y) > 1) {
    return false;
  }
  const dDoor =
    typeof doorDist === 'number'
      ? doorDist
      : selfPos
        ? dist3(selfPos, doorCenter)
        : Infinity;
  if (dDoor <= 6) return true;
  if (selfPos && preferNear) {
    const dTarget = dist3(selfPos, preferNear);
    return dist3(selfPos, doorCenter) <= dTarget + 2 && dist3(doorCenter, preferNear) <= dTarget + 2;
  }
  return false;
}

async function tryOpenClosedDoor(api, triedDoors, preferNear, allowFenceGates = false) {
  if (
    typeof api.sense.findUtilityBlock !== 'function' ||
    typeof api.actions.activateBlock !== 'function'
  ) {
    return { opened: false, ironBlocked: false };
  }
  const excludePositions = [];
  const keys = Object.keys(triedDoors);
  for (let i = 0; i < keys.length; i += 1) {
    if (triedDoors[keys[i]]) excludePositions.push(triedDoors[keys[i]]);
  }
  const door = await api.sense.findUtilityBlock({
    kind: 'door',
    maxDistance: 10,
    onlyClosed: true,
    onlyInteractable: true,
    includeFenceGates: allowFenceGates,
    ...(preferNear ? { preferNear } : {}),
    excludePositions,
  });
  if (!door || door.found !== true || !door.position) {
    const blockedIron = await api.sense.findUtilityBlock({
      kind: 'door',
      maxDistance: 10,
      onlyClosed: true,
      onlyInteractable: false,
      includeFenceGates: allowFenceGates,
      ...(preferNear ? { preferNear } : {}),
      excludePositions,
    });
    if (
      blockedIron &&
      blockedIron.found === true &&
      blockedIron.interactable === false &&
      (await isRelevantIronDoor(api, blockedIron.position, blockedIron.distance, preferNear))
    ) {
      return { opened: false, ironBlocked: true };
    }
    return { opened: false, ironBlocked: false };
  }
  triedDoors[posKey(door.position)] = door.position;

  if (typeof door.distance === 'number' && door.distance > 3.5 && !api.aborted) {
    const doorTarget = {
      x: door.position.x + 0.5,
      y: door.position.y,
      z: door.position.z + 0.5,
    };
    await api.actions.moveNear({
      position: doorTarget,
      distance: 2.8,
      verticalTolerance: 1.5,
      ...(allowFenceGates ? { allowFenceGates: true } : {}),
      timeoutMs: 3000,
    });
    if (api.aborted) return { opened: false, ironBlocked: false };
  }
  const actRes = await api.actions.activateBlock({
    position: door.position,
    desiredState: 'open',
  });
  return { opened: isOk(actRes), ironBlocked: false };
}

export async function run(api, params) {
  const itemName = normalizeItemName(params?.itemName);
  if (!itemName) {
    return { ok: false, outcome: 'failure', reason: 'invalid_item_name' };
  }
  if (params?.count !== undefined) {
    const rawCnt = Number(params.count);
    if (!Number.isFinite(rawCnt) || rawCnt <= 0) {
      return { ok: false, outcome: 'failure', reason: 'invalid_drop_count', itemName };
    }
  }
  const count = clamp(Math.floor(Number(params?.count ?? 1)) || 1, 1, 64);
  const targetName = String(params?.targetName ?? '').trim();
  const maxDistance = clamp(Number(params?.maxDistance ?? 24), 2, 32);
  const reachDistance = clamp(Number(params?.reachDistance ?? 2.5), 1.5, 4);
  const allowOpenDoors = params?.allowOpenDoors !== false;
  const allowFenceGates = params?.allowFenceGates === true;

  const hasNonAscii = /[^\x00-\x7f]/.test(itemName);
  if (!hasNonAscii && typeof api.sense.inventory === 'function') {
    const inv = await api.sense.inventory();
    if (inv && inv.readable === true && Array.isArray(inv.items)) {
      let available = 0;
      for (let i = 0; i < inv.items.length; i += 1) {
        const it = inv.items[i];
        if (normalizeItemName(it?.name) === itemName) {
          available += Number(it?.count) || 0;
        }
      }
      if (Array.isArray(inv.armor)) {
        for (let i = 0; i < inv.armor.length; i += 1) {
          const g = inv.armor[i];
          if (normalizeItemName(g?.name) === itemName) {
            available += Number(g?.count) || 1;
          }
        }
      }
      if (inv.offHandItem && normalizeItemName(inv.offHandItem?.name) === itemName) {
        available += Number(inv.offHandItem?.count) || 1;
      } else if (inv.offHandItemName && normalizeItemName(inv.offHandItemName) === itemName) {
        available += 1;
      }
      if (available <= 0) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'item_not_in_inventory',
          itemName,
          available: 0,
        };
      }
    }
  }

  const triedDoors = {};
  let doorsOpened = 0;
  let lastPlayer = null;
  let approached = false;
  let lastMoveReason = 'approach_failed';
  let escapeUsed = false;

  try {
    let approachTries = 0;
    while (approachTries < 3) {
      if (api.aborted) {
        return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
      }
      const player = await api.sense.findPlayer({
        ...(targetName ? { name: targetName } : {}),
        maxDistance,
      });
      if (!player || player.found !== true || !player.position) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'player_not_found',
          itemName,
          targetName: targetName || null,
        };
      }
      lastPlayer = player;
      const dist = typeof player.distance === 'number' ? player.distance : Infinity;
      const requireLos = params?.requireLineOfSight === true;
      if (dist <= reachDistance + 0.5 && (!requireLos || player.lineOfSight !== false)) {
        approached = true;
        break;
      }

      const moveRes = await api.actions.moveNear({
        position: player.position,
        distance: reachDistance,
        verticalTolerance: 2.0,
        ...(requireLos ? { requireLineOfSight: true } : {}),
        ...(allowFenceGates ? { allowFenceGates: true } : {}),
        timeoutMs: 8000,
      });
      if (api.aborted) {
        return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
      }
      if (isOk(moveRes)) {
        const recheck = await api.sense.findPlayer({
          ...(player.name ? { name: player.name } : targetName ? { name: targetName } : {}),
          maxDistance,
        });
        if (recheck && recheck.found === true && recheck.position) {
          lastPlayer = recheck;
          const recheckDistOk =
            typeof recheck.distance !== 'number' || recheck.distance <= reachDistance + 1.0;
          const recheckLosOk = !requireLos || recheck.lineOfSight !== false;
          if (recheckDistOk && recheckLosOk) {
            approached = true;
            break;
          }
          if (!recheckLosOk && allowOpenDoors && doorsOpened < 3) {
            const doorTry = await tryOpenClosedDoor(api, triedDoors, recheck.position, allowFenceGates);
            if (api.aborted) {
              return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
            }
            if (doorTry.opened) {
              doorsOpened += 1;
              continue;
            }
            if (doorTry.ironBlocked) {
              lastMoveReason = 'iron_door_blocked';
              break;
            }
          }
          // 玩家在移动过程中走开了或绕到墙后，若还有重追踪预算则再追一程
          approachTries += 1;
          lastMoveReason = recheckLosOk ? 'player_moved_too_far' : 'line_of_sight_blocked';
          continue;
        }
        approached = true;
        break;
      }

      const moveReason = String(moveRes?.reason ?? '');
      lastMoveReason = moveReason || 'approach_failed';
      if (
        (moveReason === 'fence_gate_blocked' && !allowFenceGates) ||
        moveReason === 'out_of_autonomy_radius' ||
        moveReason === 'protected_player_structure' ||
        moveReason === 'protected_zone' ||
        moveReason === 'functional_anchor' ||
        moveReason === 'artificial_building' ||
        moveReason === 'footing_support' ||
        moveReason === 'target_blacklisted'
      ) {
        return {
          ok: false,
          outcome: 'failure',
          reason: moveReason,
          itemName,
          targetPlayer: player.name ?? (targetName || null),
        };
      }
      if (
        moveReason === 'no_path' ||
        moveReason === 'obstacle_in_path' ||
        moveReason === 'step_timeout'
      ) {
        let doorTry = { opened: false, ironBlocked: false };
        if (allowOpenDoors && doorsOpened < 3) {
          doorTry = await tryOpenClosedDoor(api, triedDoors, player.position, allowFenceGates);
          if (api.aborted) {
            return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
          }
          if (doorTry.opened) {
            doorsOpened += 1;
            continue;
          }
        }
        if (doorTry.ironBlocked) {
          lastMoveReason = 'iron_door_blocked';
          break;
        }
        if (!escapeUsed && typeof api.actions.escapePit === 'function') {
          escapeUsed = true;
          await api.actions.escapePit({
            targetPosition: player.position,
            maxPillars: 3,
            allowHarvest: true,
          });
          approachTries += 1;
          continue;
        }
      }
      approachTries += 1;
    }

    if (api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', itemName };
    }
    if (!approached) {
      return {
        ok: false,
        outcome: 'failure',
        reason: lastMoveReason,
        itemName,
        targetPlayer: lastPlayer?.name ?? (targetName || null),
        doorsOpened,
      };
    }

    // 停步后再取一次实时玩家坐标面向对方递物
    const finalPlayer = await api.sense.findPlayer({
      ...(lastPlayer?.name ? { name: lastPlayer.name } : targetName ? { name: targetName } : {}),
      maxDistance,
    });
    const deliverTarget =
      finalPlayer && finalPlayer.found === true && finalPlayer.position ? finalPlayer : lastPlayer;
    if (!deliverTarget || !deliverTarget.position) {
      return { ok: false, outcome: 'failure', reason: 'player_not_found', itemName };
    }
    const finalDist =
      typeof deliverTarget.distance === 'number' ? deliverTarget.distance : Infinity;
    if (finalDist > reachDistance + 2.0) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'player_moved_too_far',
        itemName,
        targetPlayer: deliverTarget.name ?? null,
        distance: finalDist,
      };
    }

    await api.actions.stopMove();
    if (typeof api.actions.drop !== 'function') {
      return { ok: false, outcome: 'failure', reason: 'drop_action_unavailable', itemName };
    }

    const dropRes = await api.actions.drop({
      itemName,
      count,
      targetPosition: deliverTarget.position,
    });
    if (dropRes && dropRes.outcome === 'outcomeUnknown') {
      return {
        ok: false,
        outcome: 'outcomeUnknown',
        reason: 'outcome_unknown',
        detail: String(dropRes.reason ?? 'drop_unconfirmed'),
        itemName,
        targetPlayer: deliverTarget.name ?? null,
        doorsOpened,
      };
    }
    if (!isOk(dropRes)) {
      return {
        ok: false,
        outcome: 'failure',
        reason: String(dropRes?.reason ?? 'drop_failed'),
        itemName,
        targetPlayer: deliverTarget.name ?? null,
      };
    }

    const droppedCount = Number(dropRes.droppedCount ?? count);
    api.log(`已把 ${itemName}×${droppedCount} 递交到玩家 ${deliverTarget.name ?? '附近玩家'} 面前`);
    return {
      ok: true,
      outcome: 'success',
      reason: 'delivered',
      itemName,
      droppedCount,
      remainingCount: dropRes.remainingCount ?? null,
      targetPlayer: deliverTarget.name ?? null,
      doorsOpened,
      ...(dropRes.droppedFromSlot ? { droppedFromSlot: dropRes.droppedFromSlot } : {}),
    };
  } finally {
    if (!api.aborted) {
      try {
        await api.actions.stopMove();
      } catch {
        /* ignore */
      }
    }
  }
}
