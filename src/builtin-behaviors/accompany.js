/**
 * 内置持续 Mode 脚本：10 格舒适区自主陪伴、门前通行、安全顺手拾取掉落物与超距平滑追赶。
 *   - 玩家在 leashRadius（默认 10 格）以内时不紧逼追随，在范围内自由安全漫步、礼貌回望/观景，
 *     被注视或玩家下蹲时回应轻蹲点头；周边安全且背包未满、且距上次递物 >= 15s 时顺手拾取近处掉落物；
 *   - 玩家离开 leashRadius 以外时用 8 秒平滑切片追回期望距离；遇 no_path 先尝开闭锁非铁门/栅栏门，
 *     无门再受控调用 escapePit 脱坑。
 */

export const meta = {
  name: 'accompany',
  description: '10 格舒适区内自主伴随互动（安全漫步、门前通行、安全顺手拾取与轻蹲致意），超出范围平滑追赶。',
  params: {
    targetName: {
      type: 'string',
      default: '',
      description: '要陪伴的玩家名称；留空则自动寻找视野内最近玩家',
    },
    leashRadius: {
      type: 'number',
      default: 10,
      description: '舒适区半径（格）；玩家在此范围内不追赶，自由活动并互动',
    },
    distance: {
      type: 'number',
      default: 4,
      description: '玩家超出舒适区触发追赶时，期望追回到的水平距离（格）',
    },
    pollIntervalMs: {
      type: 'number',
      default: 600,
      description: '伴随状态轮询间隔（毫秒）',
    },
    pickUpNearbyDrops: {
      type: 'boolean',
      default: true,
      description: '舒适区内周边安全时是否顺手拾取附近地面掉落物（递物后 15 秒内自动抑制）',
    },
    allowOpenDoors: {
      type: 'boolean',
      default: true,
      description: '追赶玩家遇无路时是否允许受控开启挡路木门（常规寻路默认不经过围栏/栅栏门）',
    },
    allowFenceGates: {
      type: 'boolean',
      default: false,
      description: '追赶玩家时是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
    },
  },
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function isFinitePos(pos) {
  return (
    Boolean(pos) &&
    typeof pos.x === 'number' &&
    Number.isFinite(pos.x) &&
    typeof pos.y === 'number' &&
    Number.isFinite(pos.y) &&
    typeof pos.z === 'number' &&
    Number.isFinite(pos.z)
  );
}

function clonePos(pos) {
  return { x: pos.x, y: pos.y, z: pos.z };
}

function matchesPlayerTargetName(candidateName, targetName) {
  if (!targetName) return true;
  if (typeof candidateName !== 'string') return false;
  const cand = candidateName.trim().toLowerCase();
  const wanted = targetName.trim().toLowerCase();
  return cand !== '' && (cand === wanted || cand.includes(wanted));
}

function isFreshLastKnownPlayer(lkp, now) {
  if (!lkp || !isFinitePos(lkp.position)) return false;
  if (typeof lkp.updatedAtMs !== 'number' || !Number.isFinite(lkp.updatedAtMs) || lkp.updatedAtMs <= 0) {
    return false;
  }
  const ageMs = now - lkp.updatedAtMs;
  return ageMs >= -5000 && ageMs <= 20_000;
}

function isInsideDeathDropExclusionZone(pos, zones, now) {
  if (!isFinitePos(pos) || !Array.isArray(zones) || zones.length === 0) return false;
  for (let i = 0; i < zones.length; i += 1) {
    const z = zones[i];
    if (!z || typeof z.x !== 'number' || typeof z.y !== 'number' || typeof z.z !== 'number') continue;
    if (typeof z.expiresAtMs === 'number' && (z.expiresAtMs <= 0 || z.expiresAtMs <= now)) {
      continue;
    }
    const radius = typeof z.radius === 'number' && Number.isFinite(z.radius) && z.radius > 0 ? z.radius : 6;
    if (Math.hypot(pos.x - z.x, pos.y - z.y, pos.z - z.z) <= radius + 0.25) {
      return true;
    }
  }
  return false;
}

function updatePlayerTravelState(tracker, playerKey, playerPos, now, stationaryDwellMs) {
  if (!isFinitePos(playerPos)) {
    return { travelActive: tracker.travelActive, relaxedNow: false };
  }
  if (
    tracker.playerKey !== playerKey ||
    !tracker.anchorPos ||
    !tracker.dwellOriginPos ||
    (tracker.lastSeenAt > 0 && now - tracker.lastSeenAt > 30_000)
  ) {
    const wasActive = tracker.travelActive;
    tracker.playerKey = playerKey;
    tracker.anchorPos = clonePos(playerPos);
    tracker.dwellOriginPos = clonePos(playerPos);
    tracker.stationarySince = now;
    tracker.movingTicks = 0;
    tracker.cumulativeMove = 0;
    tracker.travelActive = false;
    tracker.lastSeenAt = now;
    return { travelActive: false, relaxedNow: wasActive };
  }

  tracker.lastSeenAt = now;
  const dwellDisp = dist3(playerPos, tracker.dwellOriginPos);
  let relaxedNow = false;

  if (dwellDisp >= 0.8) {
    tracker.movingTicks += 1;
    tracker.cumulativeMove += dwellDisp;
    tracker.dwellOriginPos = clonePos(playerPos);
    tracker.stationarySince = null;

    const anchorDist = dist3(playerPos, tracker.anchorPos);
    if (
      (anchorDist > 12 && (tracker.movingTicks >= 2 || dwellDisp >= 6)) ||
      (tracker.movingTicks >= 4 && tracker.cumulativeMove > 12 && anchorDist >= 8)
    ) {
      tracker.travelActive = true;
    }
  } else {
    if (tracker.stationarySince === null) {
      tracker.stationarySince = now;
    }
    const dwellElapsed = now - tracker.stationarySince;
    if (dwellElapsed >= 1500) {
      tracker.movingTicks = 0;
    }
    if (dwellElapsed >= stationaryDwellMs) {
      if (tracker.travelActive) {
        tracker.travelActive = false;
        relaxedNow = true;
      }
      tracker.anchorPos = clonePos(playerPos);
      tracker.cumulativeMove = 0;
      tracker.movingTicks = 0;
    }
  }

  return { travelActive: tracker.travelActive, relaxedNow };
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

async function tryOpenDoorForChase(api, failedDoors, now, preferNear, selfPos, allowFenceGates = false) {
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
      optional: true,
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

async function tryComfortZoneDropPickup(api, player, failedDropHandles, now) {
  const vitals = await api.sense.vitals();
  if (api.aborted) return false;
  const msSinceDrop = vitals?.msSinceLastDrop;
  if (typeof msSinceDrop === 'number' && msSinceDrop < 15_000) {
    return false;
  }

  const threat = await api.sense.findEntity({ kind: 'hostileMob', maxDistance: 8 });
  if (threat && threat.found === true) {
    return false;
  }

  if (typeof api.sense.inventory === 'function') {
    const inv = await api.sense.inventory();
    if (inv && inv.readable === true && inv.emptySlots === 0 && !(inv.partialSlotRooms > 0)) {
      return false;
    }
  }

  const dHandleKeys = Object.keys(failedDropHandles);
  for (let i = 0; i < dHandleKeys.length; i += 1) {
    const k = dHandleKeys[i];
    if (typeof failedDropHandles[k] !== 'number' || failedDropHandles[k] <= now) {
      delete failedDropHandles[k];
    }
  }

  let deathZonesLoaded = false;
  let deathZones = [];
  let deathZoneNowMs = now;
  const getDeathZones = async () => {
    if (deathZonesLoaded) return { zones: deathZones, nowMs: deathZoneNowMs };
    deathZonesLoaded = true;
    if (typeof api.sense.socialContext !== 'function') return { zones: deathZones, nowMs: deathZoneNowMs };
    try {
      const social = await api.sense.socialContext({ maxDistance: 24 });
      if (Array.isArray(social?.deathDropExclusionZones)) {
        deathZones = social.deathDropExclusionZones;
      }
      if (typeof social?.nowMs === 'number' && Number.isFinite(social.nowMs)) {
        deathZoneNowMs = social.nowMs;
      }
    } catch {
      deathZones = [];
    }
    return { zones: deathZones, nowMs: deathZoneNowMs };
  };

  const isEligibleDrop = (cand) => {
    if (!cand || !isFinitePos(cand.position) || !cand.handle) return false;
    const failUntil = failedDropHandles[cand.handle];
    if (typeof failUntil === 'number' && failUntil > now) return false;
    const dropDistSelf = typeof cand.distance === 'number' ? cand.distance : Infinity;
    const dropDistPlayer = isFinitePos(player.position)
      ? dist3(cand.position, player.position)
      : Infinity;
    return dropDistSelf <= 6 || dropDistPlayer <= 8;
  };

  let drop = null;
  const direct = await api.sense.findEntity({ kind: 'item', maxDistance: 8 });
  if (api.aborted) return false;
  if (direct && direct.found === true && isEligibleDrop(direct)) {
    const zInfo = await getDeathZones();
    if (api.aborted) return false;
    if (!isInsideDeathDropExclusionZone(direct.position, zInfo.zones, zInfo.nowMs)) {
      drop = direct;
    }
  }
  if (!drop && typeof api.sense.observe === 'function') {
    const obs = await api.sense.observe({ radius: 8, includeBlocks: false });
    if (api.aborted) return false;
    const entities = Array.isArray(obs?.entities) ? obs.entities : [];
    const selfPos = vitals?.position;
    let bestDist = Infinity;
    for (let i = 0; i < entities.length; i += 1) {
      const e = entities[i];
      if (!e || (e.category !== 'item' && e.kind !== 'item')) continue;
      const dSelf =
        typeof e.distance === 'number'
          ? e.distance
          : isFinitePos(selfPos) && isFinitePos(e.position)
            ? dist3(selfPos, e.position)
            : Infinity;
      const cand = { ...e, distance: dSelf };
      if (!isEligibleDrop(cand)) continue;
      const zInfo = await getDeathZones();
      if (api.aborted) return false;
      if (isInsideDeathDropExclusionZone(cand.position, zInfo.zones, zInfo.nowMs)) continue;
      if (dSelf < bestDist) {
        bestDist = dSelf;
        drop = cand;
      }
    }
  }
  if (!drop) {
    return false;
  }

  const moveRes = await api.actions.moveNear({
    position: drop.position,
    distance: 1,
    timeoutMs: 4000,
    optional: true,
  });
  if (api.aborted) return false;

  if (!isOk(moveRes)) {
    failedDropHandles[drop.handle] = Date.now() + 30_000;
    return false;
  }

  await api.sleep(250);
  if (api.aborted) return false;
  if (typeof api.sense.observe === 'function') {
    const afterObs = await api.sense.observe({ radius: 8, includeBlocks: false });
    if (api.aborted) return false;
    const remEntities = Array.isArray(afterObs?.entities) ? afterObs.entities : [];
    for (let i = 0; i < remEntities.length; i += 1) {
      if (remEntities[i]?.handle === drop.handle) {
        failedDropHandles[drop.handle] = Date.now() + 30_000;
        return false;
      }
    }
  }

  const label = drop.itemName ?? drop.name ?? '掉落物';
  api.log(`顺手拾取了附近的 ${label}`);
  return true;
}

export async function run(api, params) {
  const targetName = String(params?.targetName ?? '').trim();
  const leashRadius = clamp(Number(params?.leashRadius ?? 10), 3, 24);
  const distance = clamp(Number(params?.distance ?? 4), 1.5, Math.max(2, leashRadius - 1.5));
  const baseEffectiveLeash = Math.max(leashRadius, distance + 1.5);
  const pollIntervalMs = clamp(Number(params?.pollIntervalMs ?? 600), 150, 3000);
  const pickUpNearbyDrops = params?.pickUpNearbyDrops !== false;
  const allowOpenDoors = params?.allowOpenDoors !== false;
  const allowFenceGates = params?.allowFenceGates === true;
  const allowCombatAssist = params?.allowCombatAssist !== false;
  const allowTravelTighten = params?.tightenOnTravel !== false;
  const effectiveLeashBase = baseEffectiveLeash;
  const stationaryDwellMs = clamp(pollIntervalMs * 6, 1500, 4500);

  let iterations = 0;
  let comfortTicks = 0;
  let strollSeed = 1;
  let waitingLogged = false;
  let followLogged = false;
  let wasChasing = false;
  let lastEscapeAt = -Infinity;
  let lastIronDoorLogAt = -Infinity;
  let lastFenceGateLogAt = -Infinity;
  let lastGreetAt = -Infinity;
  let lastDropPickAt = -Infinity;
  let lastStrollAt = Date.now();
  let nextStrollDelayMs = 6000;
  const failedDropHandles = {};
  const failedDoors = {};
  const travelTracker = {
    playerKey: '',
    anchorPos: null,
    dwellOriginPos: null,
    stationarySince: null,
    movingTicks: 0,
    cumulativeMove: 0,
    travelActive: false,
    lastSeenAt: 0,
  };
  const lostPursuit = {
    startedAt: null,
    attempts: 0,
    exhausted: false,
    lastTargetPos: null,
    logged: false,
  };

  try {
    while (!api.aborted) {
      const vitals = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      if (api.aborted) break;
      if (vitals?.isSleeping === true) {
        wasChasing = false;
        comfortTicks = 0;
        await api.sleep(Math.max(400, pollIntervalMs));
        iterations += 1;
        continue;
      }

      if (
        allowCombatAssist &&
        typeof api.sense?.combatReadiness === 'function' &&
        typeof api.actions?.combatAssist === 'function'
      ) {
        const cr = await api.sense.combatReadiness(
          targetName !== '' ? { ownerName: targetName } : {},
        );
        if (api.aborted) break;
        if (cr?.shouldInterject) {
          const assistRes = await api.actions.combatAssist({
            maxDurationMs: 9500,
            ...(targetName !== '' ? { ownerName: targetName } : {}),
          });
          if (api.aborted) break;
          if (assistRes?.outcome && assistRes.outcome !== 'noop') {
            wasChasing = false;
            comfortTicks = 0;
            await api.sleep(150);
            if (api.aborted) break;
            iterations += 1;
            continue;
          }
        }
      }

      const player = await api.sense.findPlayer(
        targetName !== '' ? { name: targetName } : {},
      );
      if (api.aborted) break;

      if (!player || player.found !== true || !player.position) {
        wasChasing = false;
        comfortTicks = 0;

        const nowMissing = Date.now();
        let pursuedThisTick = false;
        if (!lostPursuit.exhausted && typeof api.sense.socialContext === 'function') {
          let social = null;
          try {
            social = await api.sense.socialContext({
              maxDistance: 64,
              ...(targetName !== '' ? { targetName } : {}),
            });
          } catch {
            social = null;
          }
          if (api.aborted) break;

          const lkp = social?.lastKnownPlayer ?? null;
          const socialNowMs =
            typeof social?.nowMs === 'number' && Number.isFinite(social.nowMs)
              ? social.nowMs
              : nowMissing;
          if (
            lkp &&
            matchesPlayerTargetName(lkp.name, targetName) &&
            isFreshLastKnownPlayer(lkp, socialNowMs)
          ) {
            const selfPos = vitals?.position;
            const lkpDist = isFinitePos(selfPos)
              ? dist3(selfPos, lkp.position)
              : typeof lkp.distance === 'number'
                ? lkp.distance
                : Infinity;
            const sameSpotAsTried =
              lostPursuit.lastTargetPos !== null &&
              dist3(lostPursuit.lastTargetPos, lkp.position) <= 1.5;

            if (lkpDist <= 3.0 || sameSpotAsTried) {
              lostPursuit.exhausted = true;
            } else {
              if (lostPursuit.startedAt === null) {
                lostPursuit.startedAt = nowMissing;
              }
              const elapsed = nowMissing - lostPursuit.startedAt;
              const remainingBudgetMs = 3500 - elapsed;
              if (lostPursuit.attempts >= 2 || remainingBudgetMs < 1800) {
                lostPursuit.exhausted = true;
              } else {
                const pursueTimeoutMs = clamp(remainingBudgetMs, 2000, 3000);
                lostPursuit.attempts += 1;
                lostPursuit.lastTargetPos = clonePos(lkp.position);
                if (!lostPursuit.logged) {
                  const label = typeof lkp.name === 'string' && lkp.name.trim() !== ''
                    ? lkp.name.trim()
                    : targetName;
                  api.log(`暂时脱离视线，朝最后已知位置追寻${label ? ` ${label}` : ''}`);
                  lostPursuit.logged = true;
                }
                const lkpName =
                  typeof lkp.name === 'string' && lkp.name.trim() !== ''
                    ? lkp.name.trim()
                    : targetName;
                const pursueRes = await api.actions.follow({
                  ...(lkpName ? { targetName: lkpName } : {}),
                  position: lkp.position,
                  distance: Math.min(3, distance),
                  timeoutMs: pursueTimeoutMs,
                  optional: true,
                });
                if (api.aborted) break;
                pursuedThisTick = true;
                if (
                  pursueRes &&
                  (pursueRes.reason === 'out_of_autonomy_radius' ||
                    pursueRes.reason === 'target_blacklisted' ||
                    pursueRes.reason === 'no_path' ||
                    pursueRes.outcome === 'invalidated')
                ) {
                  lostPursuit.exhausted = true;
                }
              }
            }
          } else {
            lostPursuit.exhausted = true;
          }
        }

        if (pursuedThisTick) {
          iterations += 1;
          await api.sleep(100);
          continue;
        }

        if (!waitingLogged) {
          api.log(`暂未发现可伴随的玩家${targetName ? ` ${targetName}` : ''}，原地等候`);
          waitingLogged = true;
          followLogged = false;
        }
        await api.actions.stopMove();
        await api.sleep(Math.max(400, pollIntervalMs));
        iterations += 1;
        continue;
      }

      lostPursuit.startedAt = null;
      lostPursuit.attempts = 0;
      lostPursuit.exhausted = false;
      lostPursuit.lastTargetPos = null;
      lostPursuit.logged = false;
      waitingLogged = false;

      const activeName = player.name ?? targetName;
      const nowLoop = Date.now();
      const travelState = updatePlayerTravelState(
        travelTracker,
        String(activeName || '').trim().toLowerCase(),
        player.position,
        nowLoop,
        stationaryDwellMs,
      );
      if (travelState.relaxedNow) {
        lastStrollAt = nowLoop;
      }
      const effectiveLeash =
        allowTravelTighten && travelState.travelActive
          ? Math.min(effectiveLeashBase, 5.5)
          : effectiveLeashBase;
      const activeDistance =
        allowTravelTighten && travelState.travelActive ? Math.min(distance, 3.0) : distance;

      if (!followLogged) {
        api.log(
          `进入陪伴模式，伴随玩家 ${activeName}（${effectiveLeash.toFixed(1)} 格内自由互动，出圈追回至 ${activeDistance} 格）`,
        );
        followLogged = true;
      }

      const currentDistance = typeof player.distance === 'number' ? player.distance : Infinity;
      const selfY = vitals?.position && typeof vitals.position.y === 'number' ? vitals.position.y : null;
      const verticalGap = selfY !== null ? Math.abs(selfY - player.position.y) : 0;
      const separatedIndoorOrBlocked =
        (player.lineOfSight === false && (player.sheltered === true || currentDistance > 4)) ||
        (player.sheltered === true && vitals?.sheltered === false && currentDistance > Math.min(4, activeDistance)) ||
        (verticalGap > 1.5 && currentDistance > 3);
      const shouldChase = currentDistance > effectiveLeash || separatedIndoorOrBlocked;
      const eyeHeight = player.crouching === true ? 1.27 : 1.62;
      const eyePos = {
        x: player.position.x,
        y: player.position.y + eyeHeight,
        z: player.position.z,
      };

      if (shouldChase) {
        wasChasing = true;
        comfortTicks = 0;
        const followStartedAt = Date.now();
        const chaseDistance = activeDistance;
        const requireInteriorSight =
          params?.requireLineOfSight === true ||
          (params?.requireLineOfSight !== false && separatedIndoorOrBlocked);
        const followRes = await api.actions.follow({
          ...(activeName ? { targetName: activeName } : {}),
          handle: player.handle ?? null,
          position: player.position,
          distance: chaseDistance,
          ...(requireInteriorSight ? { verticalTolerance: 1.5, requireLineOfSight: true } : {}),
          ...(allowFenceGates ? { allowFenceGates: true } : {}),
          timeoutMs: 8000,
        });
        if (api.aborted) break;

        const now = Date.now();
        const followElapsedMs = now - followStartedAt;
        if (followRes && followRes.reason === 'fence_gate_blocked' && !allowFenceGates) {
          if (now - lastFenceGateLogAt >= 15_000) {
            lastFenceGateLogAt = now;
            api.log('目标位于围栏/栅栏门内，常规跟随停在围栏外等候');
          }
        } else if (
          followRes &&
          (followRes.reason === 'no_path' ||
            followRes.reason === 'obstacle_in_path' ||
            followRes.reason === 'step_timeout')
        ) {
          let doorTry = { opened: false, ironBlocked: false };
          if (allowOpenDoors) {
            doorTry = await tryOpenDoorForChase(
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
            iterations += 1;
            await api.sleep(80);
            continue;
          }
          if (doorTry.ironBlocked) {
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
            api.log(`暂时找不到去 ${activeName} 身边的路，检查是否落坑并尝试受控脱困`);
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
          iterations += 1;
          await api.sleep(50);
          continue;
        }
      } else {
        const now = Date.now();
        if (wasChasing) {
          wasChasing = false;
          comfortTicks = 0;
          lastStrollAt = now;
        }

        if (comfortTicks < 2) {
          await api.actions.lookAt({
            position: eyePos,
            handle: player.handle ?? null,
          });
        } else if (
          !travelState.travelActive &&
          (player.lookingAtSelf === true || player.crouching === true) &&
          typeof api.actions.emote === 'function' &&
          now - lastGreetAt >= 10_000
        ) {
          lastGreetAt = now;
          await api.actions.emote({
            kind: 'crouch_nod',
            position: eyePos,
            handle: player.handle ?? null,
          });
        } else if (
          !travelState.travelActive &&
          pickUpNearbyDrops &&
          now - lastDropPickAt >= 4000
        ) {
          lastDropPickAt = now;
          const picked = await tryComfortZoneDropPickup(api, player, failedDropHandles, now);
          if (!api.aborted && picked) {
            await api.actions.lookAt({
              position: eyePos,
              handle: player.handle ?? null,
            });
          } else if (!api.aborted) {
            await api.actions.lookAt({
              position: eyePos,
              handle: player.handle ?? null,
            });
          }
        } else if (
          !travelState.travelActive &&
          typeof api.sense.findSafeSpot === 'function' &&
          now - lastStrollAt >= nextStrollDelayMs
        ) {
          const shelteredComfort = player.sheltered === true;
          const spotMaxRadius = shelteredComfort
            ? 4.5
            : Math.max(4, Math.min(8.5, effectiveLeash - 1.5));
          const spot = await api.sense.findSafeSpot({
            around: player.position,
            minRadius: shelteredComfort ? 1.5 : 2.5,
            maxRadius: spotMaxRadius,
            avoidSelfRadius: shelteredComfort ? 1.5 : 2.0,
            maxYDelta: 1,
            requireLineOfSight: true,
            seed: strollSeed,
          });
          strollSeed += 1;
          lastStrollAt = Date.now();
          nextStrollDelayMs = 5000 + ((strollSeed * 1373) % 4000);

          if (spot && spot.found === true && spot.position && !api.aborted) {
            await api.actions.moveNear({
              position: spot.position,
              distance: 1.5,
              verticalTolerance: 1.5,
              requireLineOfSight: true,
              timeoutMs: 4000,
              optional: true,
            });
            if (!api.aborted) {
              await api.actions.lookAt({
                position: eyePos,
                handle: player.handle ?? null,
              });
            }
          } else if (!api.aborted) {
            await api.actions.lookAt({
              position: eyePos,
              handle: player.handle ?? null,
            });
          }
        } else if (!travelState.travelActive && comfortTicks % 6 === 4 && player.lookingAtSelf !== true) {
          const glanceAngle = (comfortTicks * 1.1) % (Math.PI * 2);
          await api.actions.lookAt({
            position: {
              x: player.position.x + Math.cos(glanceAngle) * 5,
              y: player.position.y + 1.62,
              z: player.position.z + Math.sin(glanceAngle) * 5,
            },
          });
        } else {
          await api.actions.lookAt({
            position: eyePos,
            handle: player.handle ?? null,
          });
        }
        comfortTicks += 1;
      }

      iterations += 1;
      await api.sleep(pollIntervalMs);
    }

    return {
      ok: !api.aborted,
      reason: api.aborted ? 'aborted' : 'stopped',
      mode: 'accompany',
      iterations,
    };
  } finally {
    if (!api.aborted) {
      try {
        await api.actions.stopMove();
      } catch {
        // 退出收尾尽力停步
      }
    }
  }
}
