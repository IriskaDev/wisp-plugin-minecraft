/**
 * 内置行动脚本：持续跟随指定玩家并保持目标距离。
 * 目标消失后立即停止移动并诚实回报 `target_lost`。
 */

export const meta = {
  name: 'follow_player',
  description: '持续跟随指定玩家并保持目标距离（支持最远 96 格追踪与划船追随），留空目标名时自动锁定主人或视野内唯一/最近玩家；目标消失后诚实回报 target_lost。',
  params: {
    targetName: {
      type: 'string',
      required: false,
      default: '',
      description: '要跟随的玩家名称；留空自动锁定主人或视野内最近玩家',
    },
    distance: {
      type: 'number',
      default: 3,
      description: '期望保持的水平距离（格）',
    },
    durationMs: {
      type: 'number',
      default: 20000,
      description: '持续跟随总时长上限（毫秒）',
    },
    pollIntervalMs: {
      type: 'number',
      default: 300,
      description: '跟随循环的轮询间隔（毫秒）',
    },
    allowOpenDoors: {
      type: 'boolean',
      default: true,
      description: '跟随途中遇无路时是否允许受控开启挡路木门（常规寻路默认不经过围栏/栅栏门）',
    },
    allowFenceGates: {
      type: 'boolean',
      default: false,
      description: '跟随时是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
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

function pruneExpiredMap(map, now, maxEntries = 48) {
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const entry = map[k];
    if (!entry || typeof entry.until !== 'number' || entry.until <= now) {
      delete map[k];
    }
  }
  const rem = Object.keys(map);
  if (rem.length > maxEntries) {
    const overflow = rem.length - maxEntries;
    for (let i = 0; i < overflow; i += 1) {
      delete map[rem[i]];
    }
  }
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

async function isRelevantIronDoor(api, doorPos, doorDist, preferNear, passedSelfPos) {
  if (!doorPos) return false;
  let selfPos = passedSelfPos ?? null;
  if (!selfPos && typeof api.sense.vitals === 'function') {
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

async function tryOpenDoorForFollow(api, failedDoors, now, preferNear, selfPos, allowFenceGates = false) {
  if (
    typeof api.sense.findUtilityBlock !== 'function' ||
    typeof api.actions.activateBlock !== 'function'
  ) {
    return { opened: false, ironBlocked: false };
  }
  pruneExpiredMap(failedDoors, now);
  const excludePositions = [];
  const dKeys = Object.keys(failedDoors);
  for (let i = 0; i < dKeys.length; i += 1) {
    const entry = failedDoors[dKeys[i]];
    if (entry && entry.until > now) {
      excludePositions.push(entry.pos);
    }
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
      (await isRelevantIronDoor(api, blockedIron.position, blockedIron.distance, preferNear, selfPos))
    ) {
      return { opened: false, ironBlocked: true };
    }
    return { opened: false, ironBlocked: false };
  }
  const key = posKey(door.position);
  if (typeof door.distance === 'number' && door.distance > 3.5 && !api.aborted) {
    const doorTarget = {
      x: door.position.x + 0.5,
      y: door.position.y,
      z: door.position.z + 0.5,
    };
    const mRes = await api.actions.moveNear({
      position: doorTarget,
      distance: 2.8,
      verticalTolerance: 1.5,
      ...(allowFenceGates ? { allowFenceGates: true } : {}),
      timeoutMs: 3000,
    });
    if (api.aborted) return { opened: false, ironBlocked: false };
    if (!isOk(mRes)) {
      failedDoors[key] = { pos: door.position, until: Date.now() + 10_000 };
      return { opened: false, ironBlocked: false };
    }
  }
  const actRes = await api.actions.activateBlock({
    position: door.position,
    desiredState: 'open',
  });
  if (isOk(actRes)) {
    api.log(`顺手推开挡路门 ${door.name ?? 'door'} 继续跟随`);
    return { opened: true, ironBlocked: false };
  }
  failedDoors[key] = { pos: door.position, until: Date.now() + 10_000 };
  return { opened: false, ironBlocked: false };
}

export async function run(api, params) {
  let targetName = String(params?.targetName || '').trim();
  if (!targetName) {
    if (typeof api.sense.findPlayer === 'function') {
      const autoPlayer = await api.sense.findPlayer({ maxDistance: 64 });
      if (autoPlayer && autoPlayer.found === true && typeof autoPlayer.name === 'string' && autoPlayer.name.trim() !== '') {
        targetName = autoPlayer.name.trim();
      }
    }
    if (!targetName && typeof api.sense.observe === 'function') {
      try {
        const obs = await api.sense.observe({ radius: 32, includeBlocks: false });
        const players = Array.isArray(obs?.entities)
          ? obs.entities.filter((e) => e && e.category === 'player' && typeof (e.name ?? e.displayName) === 'string')
          : [];
        if (players.length > 0) {
          players.sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999));
          targetName = String(players[0].name ?? players[0].displayName ?? '').trim();
        }
      } catch {
        // ignore
      }
    }
  }
  if (!targetName) {
    return { ok: false, reason: 'missing_target_name' };
  }

  const distance = clamp(Number(params.distance ?? 3), 1, 12);
  const durationMs = clamp(Number(params.durationMs ?? 20000), 100, 60000);
  const pollIntervalMs = clamp(Number(params.pollIntervalMs ?? 300), 20, 2000);
  const allowOpenDoors = params?.allowOpenDoors !== false;
  const allowFenceGates = params?.allowFenceGates === true;

  const startedAt = Date.now();
  let iterations = 0;
  let lastEscapeAt = -Infinity;
  let lastIronDoorLogAt = -Infinity;
  let lastFenceGateLogAt = -Infinity;
  let lastSeenPos = null;
  let lastSeenAt = 0;
  let lastBoatPos = null;
  let passengerStallSince = 0;
  const failedDoors = {};

  api.log(`开始跟随玩家 ${targetName}（目标距离 ${distance} 格）`);

  try {
    while (!api.aborted) {
      const elapsedMs = Date.now() - startedAt;
      const remainingMs = durationMs - elapsedMs;
      if (remainingMs <= 0) {
        return {
          ok: true,
          reason: 'duration_completed',
          targetName,
          iterations,
          elapsedMs,
        };
      }

      const vitals = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      if (api.aborted) break;

      let player = await api.sense.findPlayer({ name: targetName, maxDistance: 96 });
      if (!player || player.found !== true || !player.position) {
        const nowMissing = Date.now();
        if (lastSeenPos && nowMissing - lastSeenAt <= 6000) {
          const selfPosNow = vitals?.position ?? null;
          const gap = selfPosNow ? dist3(selfPosNow, lastSeenPos) : Infinity;
          if (gap > distance + 1) {
            if (
              vitals?.inVehicle === true &&
              vitals?.inBoat === true &&
              vitals?.isVehicleDriver !== false &&
              typeof api.actions.steerBoat === 'function'
            ) {
              await api.actions.steerBoat({
                targetName,
                position: lastSeenPos,
                distance: Math.max(distance, 3.0),
                timeoutMs: Math.min(6000, remainingMs),
                autoDismountAtShore: true,
              });
            } else if (typeof api.actions.moveNear === 'function') {
              await api.actions.moveNear({
                position: lastSeenPos,
                distance: Math.max(distance, 2.5),
                verticalTolerance: 3,
                timeoutMs: Math.min(6000, remainingMs),
              });
            }
            if (api.aborted) break;
            player = await api.sense.findPlayer({ name: targetName, maxDistance: 96 });
          }
        }
      }
      if (!player || player.found !== true || !player.position) {
        await api.actions.stopMove();
        api.log(`玩家 ${targetName} 已不在视野中，停止跟随`);
        return {
          ok: false,
          reason: 'target_lost',
          targetName,
          iterations,
          elapsedMs: Date.now() - startedAt,
        };
      }
      lastSeenPos = { x: player.position.x, y: player.position.y, z: player.position.z };
      lastSeenAt = Date.now();

      const currentDistance = typeof player.distance === 'number' ? player.distance : Infinity;
      const inBoat = vitals?.inVehicle === true && vitals?.inBoat === true;
      let fastContinue = false;
      if (inBoat) {
        const isDriver = vitals?.isVehicleDriver !== false;
        const targetLower = targetName.toLowerCase();
        if (isDriver && typeof api.actions.steerBoat === 'function') {
          if (currentDistance > Math.max(distance, 3.2)) {
            const steerRes = await api.actions.steerBoat({
              targetName,
              position: player.position,
              distance: Math.max(distance, 3.0),
              timeoutMs: Math.min(10000, remainingMs),
              autoDismountAtShore: true,
            });
            if (api.aborted) break;
            if (
              !isOk(steerRes) &&
              steerRes?.reason === 'boat_blocked_by_shore' &&
              currentDistance > distance + 2 &&
              typeof api.actions.dismountVehicle === 'function'
            ) {
              await api.actions.dismountVehicle({});
              if (api.aborted) break;
            }
            fastContinue = true;
          } else {
            await api.actions.lookAt({
              position: player.position,
              handle: player.handle ?? null,
            });
          }
        } else {
          const sameBoatWithTarget =
            (Array.isArray(vitals?.vehiclePassengers) &&
              vitals.vehiclePassengers.some((n) => String(n || '').toLowerCase() === targetLower)) ||
            String(vitals?.vehicleDriverName || '').toLowerCase() === targetLower;
          if (sameBoatWithTarget) {
            passengerStallSince = 0;
            lastBoatPos = vitals?.position ?? null;
            await api.actions.lookAt({
              position: player.position,
              handle: player.handle ?? null,
            });
          } else {
            const nowP = Date.now();
            const curPos = vitals?.position ?? null;
            if (lastBoatPos && curPos && dist3(lastBoatPos, curPos) >= 0.5) {
              lastBoatPos = { ...curPos };
              passengerStallSince = 0;
            } else {
              if (!lastBoatPos && curPos) lastBoatPos = { ...curPos };
              if (passengerStallSince === 0) passengerStallSince = nowP;
            }
            if (
              currentDistance > Math.max(distance + 4, 10) &&
              passengerStallSince > 0 &&
              nowP - passengerStallSince >= 6000 &&
              typeof api.actions.dismountVehicle === 'function'
            ) {
              await api.actions.dismountVehicle({});
              if (api.aborted) break;
              passengerStallSince = 0;
              fastContinue = true;
            } else {
              await api.actions.lookAt({
                position: player.position,
                handle: player.handle ?? null,
              });
            }
          }
        }
      } else {
        passengerStallSince = 0;
        lastBoatPos = null;
        const indoorFollowDist = Math.min(distance, 2.0);
        const outsideWhilePlayerInside =
          player.sheltered === true &&
          vitals?.sheltered === false &&
          currentDistance > indoorFollowDist;
        const separatedInterior =
          (params?.requireLineOfSight === true && player.lineOfSight === false) ||
          outsideWhilePlayerInside;
        const shouldFollow = currentDistance > distance || separatedInterior;
        if (shouldFollow) {
          const followStartedAt = Date.now();
          const followDistance = distance;
          const followRes = await api.actions.follow({
            targetName,
            handle: player.handle ?? null,
            position: player.position,
            distance: followDistance,
            maxDistance: 96,
            verticalTolerance: Number.isFinite(Number(params?.verticalTolerance))
              ? Number(params.verticalTolerance)
              : 2.0,
            ...(params?.requireLineOfSight === true ? { requireLineOfSight: true } : {}),
            ...(allowFenceGates ? { allowFenceGates: true } : {}),
            timeoutMs: Math.min(currentDistance > 24 ? 12000 : 8000, remainingMs),
          });
          const now = Date.now();
          const followElapsedMs = now - followStartedAt;
          if (
            !api.aborted &&
            followRes &&
            followRes.reason === 'fence_gate_blocked' &&
            !allowFenceGates
          ) {
            if (now - lastFenceGateLogAt >= 15_000) {
              lastFenceGateLogAt = now;
              api.log('目标位于围栏/栅栏门内，常规跟随停在围栏外等候');
            }
          } else if (
            !api.aborted &&
            followRes &&
            (followRes.reason === 'no_path' ||
              followRes.reason === 'obstacle_in_path' ||
              followRes.reason === 'step_timeout')
          ) {
            let doorTry = { opened: false, ironBlocked: false };
            if (allowOpenDoors) {
              doorTry = await tryOpenDoorForFollow(
                api,
                failedDoors,
                now,
                player.position,
                vitals?.position ?? null,
                allowFenceGates,
              );
              if (api.aborted) break;
            }
            if (doorTry.opened) {
              fastContinue = true;
            } else if (doorTry.ironBlocked) {
              if (now - lastIronDoorLogAt >= 15_000) {
                lastIronDoorLogAt = now;
                api.log('前方挡路门为铁门（需红石控制），无法手动推开');
              }
            } else if (
              typeof api.actions.escapePit === 'function' &&
              now - lastEscapeAt >= 15_000 &&
              currentDistance <= 24
            ) {
              lastEscapeAt = now;
              await api.actions.escapePit({
                targetPosition: player.position,
                maxPillars: 3,
                allowHarvest: true,
              });
            }
          } else if (
            followRes &&
            followRes.outcome !== 'success' &&
            followRes.reason !== 'no_path' &&
            (followElapsedMs >= 1000 ||
              String(followRes.reason || '').startsWith('跟随超时'))
          ) {
            fastContinue = true;
          }
        } else {
          await api.actions.lookAt({
            position: player.position,
            handle: player.handle ?? null,
          });
        }
      }

      iterations += 1;
      const leftAfterStep = durationMs - (Date.now() - startedAt);
      if (leftAfterStep <= 0) {
        return {
          ok: true,
          reason: 'duration_completed',
          targetName,
          iterations,
          elapsedMs: Date.now() - startedAt,
        };
      }

      await api.sleep(fastContinue ? Math.min(50, leftAfterStep) : Math.min(pollIntervalMs, leftAfterStep));
    }

    return {
      ok: false,
      reason: 'aborted',
      targetName,
      iterations,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    if (!api.aborted) {
      try {
        await api.actions.stopMove();
      } catch {
        // 退出收尾阶段尽力停步
      }
    }
  }
}
