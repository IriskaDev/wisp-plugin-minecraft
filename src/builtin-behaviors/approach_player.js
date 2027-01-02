/**
 * 内置行动脚本：移动到指定玩家附近后停止并转向对方。
 */

export const meta = {
  name: 'approach_player',
  description: '移动到指定玩家附近后停止并转向对方，途经闭锁可开门支持受控开启。',
  params: {
    targetName: {
      type: 'string',
      required: false,
      default: '',
      description: '要靠近的玩家名称；留空且视野内仅有 1 名玩家时自动锁定',
    },
    distance: {
      type: 'number',
      default: 2.5,
      description: '停靠距离（格）',
    },
    timeoutMs: {
      type: 'number',
      default: 12000,
      description: '移动超时上限（毫秒）',
    },
    allowOpenDoors: {
      type: 'boolean',
      default: true,
      description: '靠近途中遇闭锁非铁门时是否允许受控开启（常规寻路默认不经过围栏/栅栏门）',
    },
    allowFenceGates: {
      type: 'boolean',
      default: false,
      description: '靠近玩家时是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
    },
  },
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function isOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function distXZ(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function computeFinalVerticalTolerance(distance) {
  return distance < 1.44 ? 0.75 : 1.0;
}

function hasPlayerPerceptionMeta(player) {
  return Boolean(
    player &&
      (player.lineOfSight !== undefined ||
        player.crouching !== undefined ||
        player.lookingAtSelf !== undefined ||
        player.sheltered !== undefined ||
        player.inWater !== undefined ||
        player.onDryLand !== undefined),
  );
}

function shouldRequireDryLandForPlayer(vitals, playerPos, playerObj, params) {
  if (params?.requireDryLand === true) return true;
  if (params?.requireDryLand === false) return false;
  if (!vitals || vitals.inWater !== true || vitals.onGround === true) return false;
  if (playerObj?.onDryLand === true || playerObj?.inWater === false) return true;
  const selfPos = vitals.position ?? null;
  if (!selfPos || !playerPos) return true;
  return playerPos.y >= selfPos.y + 0.25;
}

function isVitalsDry(vitals) {
  if (!vitals) return true;
  return vitals.inWater !== true && vitals.onDryLand !== false;
}

async function readVitalsSafely(api) {
  if (typeof api.sense?.vitals !== 'function') return null;
  try {
    return await api.sense.vitals();
  } catch {
    return null;
  }
}

async function moveNearOnceAndStop(
  api,
  position,
  distance,
  timeoutMs,
  requireLineOfSight = true,
  extraOptions = {},
) {
  const verticalTolerance =
    typeof extraOptions.verticalTolerance === 'number'
      ? extraOptions.verticalTolerance
      : computeFinalVerticalTolerance(distance);
  try {
    return await api.actions.moveNear({
      position,
      distance,
      verticalTolerance,
      ...(requireLineOfSight ? { requireLineOfSight: true } : {}),
      ...(extraOptions.requireDryLand === true ? { requireDryLand: true } : {}),
      ...(extraOptions.allowFenceGates === true ? { allowFenceGates: true } : {}),
      timeoutMs,
    });
  } finally {
    if (!api.aborted) {
      try {
        await api.actions.stopMove();
      } catch {
        // 尽力清空移动控制状态
      }
    }
  }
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

async function tryOpenDoorForApproach(api, triedDoors, preferNear, allowFenceGates = false) {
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
    const mRes = await moveNearOnceAndStop(api, doorTarget, 2.8, 3000, false, {
      allowFenceGates,
    });
    if (api.aborted || !isOk(mRes)) return { opened: false, ironBlocked: false };
  }
  const actRes = await api.actions.activateBlock({
    position: door.position,
    desiredState: 'open',
  });
  if (isOk(actRes)) {
    api.log(`顺手推开挡路门 ${door.name ?? 'door'} 继续走向玩家`);
    return { opened: true, ironBlocked: false };
  }
  return { opened: false, ironBlocked: false };
}

export async function run(api, params) {
  let targetName = typeof params?.targetName === 'string' ? params.targetName.trim() : '';

  const rawDist = Number(params?.distance ?? 2.5);
  const distance = clamp(Number.isFinite(rawDist) ? rawDist : 2.5, 1, 10);
  const verticalTolerance = computeFinalVerticalTolerance(distance);
  const rawTimeout = Number(params?.timeoutMs ?? 12000);
  const timeoutMs = clamp(Number.isFinite(rawTimeout) ? rawTimeout : 12000, 500, 30000);
  const allowOpenDoors = params?.allowOpenDoors !== false;
  const allowFenceGates = params?.allowFenceGates === true;
  const deadline = Date.now() + timeoutMs;

  let player = null;
  if (!targetName) {
    let observedPlayers = null;
    if (typeof api.sense?.observe === 'function') {
      try {
        const obs = await api.sense.observe({ includeBlocks: false });
        if (api.aborted) {
          return { ok: false, reason: 'aborted', targetName: '' };
        }
        if (obs && Array.isArray(obs.entities)) {
          const seenKeys = new Set();
          const playersList = [];
          for (let i = 0; i < obs.entities.length; i += 1) {
            const e = obs.entities[i];
            if (!e) continue;
            if (e.category !== 'player' && e.kind !== 'player') continue;
            const rawName = String(e.name ?? e.displayName ?? '').trim();
            const key = rawName ? rawName.toLowerCase() : String(e.handle ?? `idx:${i}`);
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            playersList.push({
              name: rawName,
              distance: typeof e.distance === 'number' && Number.isFinite(e.distance) ? e.distance : Infinity,
            });
          }
          observedPlayers = playersList;
        }
      } catch {
        observedPlayers = null;
      }
    }

    if (observedPlayers === null || observedPlayers.length === 0) {
      return {
        ok: false,
        reason: 'missing_target_name',
        detail:
          observedPlayers === null
            ? '未指定 targetName 且周边感知暂不可用，请明确指定 targetName'
            : '未指定 targetName，且当前视野内未找到可追踪玩家，请指定 targetName',
      };
    }

    let multiPlayerAutoPicked = false;
    if (observedPlayers.length >= 2) {
      observedPlayers.sort((a, b) => a.distance - b.distance);
      const named = observedPlayers.filter((p) => p.name && p.name.trim().length > 0);
      if (named.length === 0) {
        return {
          ok: false,
          reason: 'missing_target_name',
          detail: `未指定 targetName，且视野内 ${observedPlayers.length} 名玩家均无法识别名称，请指定 targetName`,
        };
      }
      observedPlayers = named;
      multiPlayerAutoPicked = true;
    }

    const candidateName = observedPlayers[0].name ? observedPlayers[0].name.trim() : '';
    if (!candidateName) {
      return {
        ok: false,
        reason: 'missing_target_name',
        detail: '未指定 targetName，且无法识别唯一玩家名称，请指定 targetName',
      };
    }

    const probe = await api.sense.findPlayer({ name: candidateName });
    if (api.aborted) {
      return { ok: false, reason: 'aborted', targetName: '' };
    }
    if (!probe || probe.found !== true || !probe.position) {
      return {
        ok: false,
        reason: 'missing_target_name',
        detail: '未指定 targetName，且当前视野内未找到可追踪玩家，请指定 targetName',
      };
    }
    const resolvedName = String(probe.name || candidateName).trim();
    if (!resolvedName) {
      return {
        ok: false,
        reason: 'missing_target_name',
        detail: '未指定 targetName，且无法识别唯一玩家名称，请指定 targetName',
      };
    }
    targetName = resolvedName;
    player = probe;
  } else {
    player = await api.sense.findPlayer({ name: targetName });
    if (!player || player.found !== true || !player.position) {
      api.log(`视野内未找到玩家 ${targetName}`);
      return { ok: false, reason: 'target_not_found', targetName };
    }
  }

  api.log(`正在走向玩家 ${targetName}`);
  const triedDoors = {};
  let doorsOpened = 0;
  let losRetryCount = 0;
  let waterDryRetryCount = 0;
  let attempts = 0;
  let moveResult = null;
  let lastFailed = true;

  while (!api.aborted && attempts < 6) {
    attempts += 1;
    const prevTargetPos = player.position;
    const checkVitals = hasPlayerPerceptionMeta(player);
    const preVitals = checkVitals ? await readVitalsSafely(api) : null;
    if (api.aborted) {
      return { ok: false, reason: 'aborted', targetName };
    }
    const needDryLand = shouldRequireDryLandForPlayer(preVitals, prevTargetPos, player, params);
    const requireLos = params?.requireLineOfSight === true;
    const remaining = Math.max(500, deadline - Date.now());
    moveResult = await moveNearOnceAndStop(api, prevTargetPos, distance, remaining, requireLos, {
      verticalTolerance,
      requireDryLand: needDryLand,
      allowFenceGates,
    });
    if (api.aborted) {
      return { ok: false, reason: 'aborted', targetName };
    }

    const failed =
      !moveResult ||
      moveResult.ok === false ||
      moveResult.outcome === 'failure' ||
      moveResult.outcome === 'timeout' ||
      moveResult.outcome === 'invalidated';
    lastFailed = failed;

    let latest = null;
    if (!failed) {
      // 抵达后重新读取一次玩家最新位置并确认未被墙体隔断再转向对方
      latest = await api.sense.findPlayer({ name: targetName });
      if (api.aborted) {
        return { ok: false, reason: 'aborted', targetName };
      }
      const latestBlocked = Boolean(requireLos && latest && latest.found === true && latest.lineOfSight === false);
      if (!latestBlocked) {
        const lookTarget =
          latest && latest.found === true && latest.position ? latest.position : player.position;
        const shouldCheckPostVitals = checkVitals || hasPlayerPerceptionMeta(latest);
        const postVitals = shouldCheckPostVitals ? await readVitalsSafely(api) : null;
        if (api.aborted) {
          return { ok: false, reason: 'aborted', targetName };
        }
        const postNeedDry =
          needDryLand || shouldRequireDryLandForPlayer(postVitals, lookTarget, latest ?? player, params);
        const postPos = postVitals?.position ?? null;
        const postDyExceeded =
          postPos !== null && Math.abs(postPos.y - lookTarget.y) > verticalTolerance + 0.1;
        const postHorizExceeded =
          postPos !== null && distXZ(postPos, lookTarget) > distance + 0.5;
        const stuckOffDry = postNeedDry && postVitals !== null && !isVitalsDry(postVitals);
        if (stuckOffDry || postDyExceeded || postHorizExceeded) {
          if (latest && latest.found === true && latest.position) {
            player = latest;
          }
          waterDryRetryCount += 1;
          if (waterDryRetryCount <= 2 && Date.now() < deadline) {
            await api.sleep(150);
            continue;
          }
          return {
            ok: false,
            reason: stuckOffDry ? 'target_not_dry_land' : 'move_failed',
            targetName,
            move: moveResult,
          };
        }

        const lookHandle =
          latest && latest.found === true ? (latest.handle ?? null) : (player.handle ?? null);

        await api.actions.lookAt({
          position: lookTarget,
          handle: lookHandle,
        });

        return {
          ok: true,
          reason: 'arrived',
          targetName,
          position: lookTarget,
          ...(doorsOpened > 0 ? { doorsOpened } : {}),
        };
      }
      if (latest && latest.found === true && latest.position) {
        player = latest;
      }
    }

    const moveReason = String(moveResult?.reason ?? '');
    if (
      (moveReason === 'fence_gate_blocked' && !allowFenceGates) ||
      moveReason === 'out_of_autonomy_radius' ||
      moveReason === 'protected_player_structure' ||
      moveReason === 'protected_zone' ||
      moveReason === 'functional_anchor' ||
      moveReason === 'artificial_building' ||
      moveReason === 'footing_support' ||
      moveReason === 'target_blacklisted' ||
      moveReason === 'target_not_dry_land' ||
      moveReason === 'require_dry_land_not_met'
    ) {
      return {
        ok: false,
        reason: moveReason === 'require_dry_land_not_met' ? 'target_not_dry_land' : moveReason,
        targetName,
        move: moveResult,
      };
    }

    let doorTry = { opened: false, ironBlocked: false };
    const canRetryDoor =
      allowOpenDoors &&
      doorsOpened < 4 &&
      Date.now() < deadline &&
      (moveReason === 'no_path' ||
        moveReason === 'obstacle_in_path' ||
        moveReason === 'step_timeout' ||
        !failed);
    if (canRetryDoor) {
      doorTry = await tryOpenDoorForApproach(api, triedDoors, player.position, allowFenceGates);
      if (api.aborted) {
        return { ok: false, reason: 'aborted', targetName };
      }
      if (doorTry.opened) {
        doorsOpened += 1;
        const refreshed = await api.sense.findPlayer({ name: targetName });
        if (refreshed && refreshed.found === true && refreshed.position) {
          player = refreshed;
        }
        if (Date.now() < deadline) continue;
      } else if (doorTry.ironBlocked) {
        api.log('前方门为铁门（需红石控制），无法手动推开');
        return {
          ok: false,
          reason: 'iron_door_blocked',
          targetName,
          move: moveResult,
        };
      }
    }

    if (
      !failed &&
      !doorTry.opened &&
      !doorTry.ironBlocked &&
      latest &&
      latest.found === true &&
      latest.position &&
      dist3(latest.position, prevTargetPos) > 0.5 &&
      losRetryCount < 3 &&
      Date.now() < deadline
    ) {
      losRetryCount += 1;
      player = latest;
      continue;
    }

    return {
      ok: false,
      reason: moveResult && moveResult.reason ? moveResult.reason : failed ? 'move_failed' : 'line_of_sight_blocked',
      targetName,
      move: moveResult,
    };
  }

  return {
    ok: false,
    reason:
      moveResult && moveResult.reason
        ? moveResult.reason
        : !lastFailed
          ? 'line_of_sight_blocked'
          : 'move_failed',
    targetName,
    move: moveResult,
  };
}
