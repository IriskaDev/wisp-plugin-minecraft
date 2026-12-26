/**
 * 内置一次性 Task 脚本：在主世界夜晚或雷暴时寻找可用床铺入睡，支持守望到天亮或多人等待超时保持躺床。
 */

export const meta = {
  name: 'sleep_in_bed',
  description: '寻找附近可用床铺并上床睡觉；主世界默认等待夜晚/雷暴与周边安全，非主世界交由游戏原生逻辑处理。',
  params: {
    maxDistance: {
      type: 'number',
      default: 16,
      description: '搜寻附近可用床铺的半径（格，2–32，默认 16）',
    },
    waitUntilMorning: {
      type: 'boolean',
      default: true,
      description: '躺下后是否持续守望到自然醒/天亮（默认 true）',
    },
    maxWaitMs: {
      type: 'number',
      default: 45000,
      description: '多人服等待他人一同入睡的最长守望时间（毫秒，2000–55000，默认 45000）',
    },
    safeHostileRadius: {
      type: 'number',
      default: 0,
      description: '可选：周边敌对生物警界半径（格，默认 0 不前置拦睡，传正数则避开近距敌怪）',
    },
    allowOpenDoors: {
      type: 'boolean',
      default: true,
      description: '寻床进屋途中遇关门时是否允许受控开门',
    },
    position: {
      type: 'object',
      description: '可选：指定目标床位坐标 { x, y, z }；留空则自动寻找附近最近可用床铺',
    },
  },
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function normalizeDim(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  return s.startsWith('minecraft:') ? s.slice('minecraft:'.length) : s;
}

function isNightOrStorm(vitals) {
  const thunderstorm = vitals?.isRaining === true && Number(vitals?.thunderState ?? 0) > 0;
  if (thunderstorm) return true;
  const rawTod = vitals?.timeOfDay;
  if (typeof rawTod !== 'number' || !Number.isFinite(rawTod)) return false;
  const tod = ((Math.floor(rawTod) % 24_000) + 24_000) % 24_000;
  if (vitals?.isRaining === true && tod >= 12010 && tod <= 23999) return true;
  return tod >= 12541 && tod <= 23458;
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function parseBedCoord(raw) {
  if (Array.isArray(raw) && raw.length >= 3) {
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    const z = Number(raw[2]);
    if (
      raw[0] !== null && raw[0] !== '' && typeof raw[0] !== 'boolean' && Number.isFinite(x) &&
      raw[1] !== null && raw[1] !== '' && typeof raw[1] !== 'boolean' && Number.isFinite(y) &&
      raw[2] !== null && raw[2] !== '' && typeof raw[2] !== 'boolean' && Number.isFinite(z)
    ) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
    return null;
  }
  if (typeof raw === 'string') {
    const m = raw.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m) {
      return { x: Math.floor(Number(m[1])), y: Math.floor(Number(m[2])), z: Math.floor(Number(m[3])) };
    }
    return null;
  }
  if (raw && typeof raw === 'object') {
    if (raw.position !== undefined) return parseBedCoord(raw.position);
    const x = Number(raw.x);
    const y = Number(raw.y);
    const z = Number(raw.z);
    if (
      raw.x !== null && raw.x !== '' && typeof raw.x !== 'boolean' && Number.isFinite(x) &&
      raw.y !== null && raw.y !== '' && typeof raw.y !== 'boolean' && Number.isFinite(y) &&
      raw.z !== null && raw.z !== '' && typeof raw.z !== 'boolean' && Number.isFinite(z)
    ) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
  }
  return null;
}

function resolveExplicitBedPosition(params) {
  if (!params || typeof params !== 'object') return { hasExplicit: false, position: null };
  if (params.position !== undefined) {
    return { hasExplicit: true, position: parseBedCoord(params.position) };
  }
  if (params.target !== undefined) {
    return { hasExplicit: true, position: parseBedCoord(params.target) };
  }
  if (params.x !== undefined || params.y !== undefined || params.z !== undefined) {
    return { hasExplicit: true, position: parseBedCoord(params) };
  }
  return { hasExplicit: false, position: null };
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

async function tryOpenClosedDoor(api, triedDoors, preferNear, selfPos) {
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
    ...(preferNear ? { preferNear } : {}),
    excludePositions,
  });
  if (!door || door.found !== true || !door.position) {
    const blockedIron = await api.sense.findUtilityBlock({
      kind: 'door',
      maxDistance: 10,
      onlyClosed: true,
      onlyInteractable: false,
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
  const scriptStartedAt = Date.now();
  const maxDistance = clamp(Number(params?.maxDistance ?? 16), 2, 32);
  const waitUntilMorning = params?.waitUntilMorning !== false;
  const maxWaitMs = clamp(Number(params?.maxWaitMs ?? 45000), 2000, 55000);
  const rawSafeRadius =
    params?.safeHostileRadius !== undefined && params?.safeHostileRadius !== null
      ? Number(params.safeHostileRadius)
      : 0;
  const safeHostileRadius = Number.isFinite(rawSafeRadius) ? clamp(rawSafeRadius, 0, 16) : 0;
  const allowDaySpawn = params?.allowDaySpawn === true || params?.setSpawnOnly === true;
  const allowOpenDoors = params?.allowOpenDoors !== false;

  const initialVitals = await api.sense.vitals();
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted', isSleeping: false };
  }

  const dim = normalizeDim(initialVitals?.dimension);
  if (dim === 'overworld') {
    if (!allowDaySpawn && initialVitals?.isSleeping !== true && !isNightOrStorm(initialVitals)) {
      const rawTod = initialVitals?.timeOfDay;
      const sleepStart = initialVitals?.isRaining === true ? 12010 : 12541;
      const isPreDusk =
        typeof rawTod === 'number' &&
        Number.isFinite(rawTod) &&
        (() => {
          const tod = ((Math.floor(rawTod) % 24_000) + 24_000) % 24_000;
          return tod >= 10500 && tod < sleepStart;
        })();
      return {
        ok: false,
        outcome: 'failure',
        reason: 'not_night_or_thunderstorm',
        timeOfDay: initialVitals?.timeOfDay ?? null,
        detail: isPreDusk
          ? '现在天还没完全黑，暂未到入睡时段，再稍等一会儿就能躺下了。'
          : '现在还是白天，既不是夜晚也不是雷暴，暂时还睡不了觉。',
      };
    }

    if (safeHostileRadius > 0 && typeof api.sense.findEntity === 'function') {
      const initialThreat = await api.sense.findEntity({
        kind: 'hostileMob',
        maxDistance: safeHostileRadius,
      });
      if (initialThreat && initialThreat.found === true) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'monsters_nearby',
          threat: initialThreat.name ?? null,
        };
      }
    }
  }

  const explicitBed = resolveExplicitBedPosition(params);
  if (explicitBed.hasExplicit && explicitBed.position === null) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_position',
      isSleeping: false,
    };
  }

  if (
    typeof api.actions.sleep !== 'function' ||
    (!explicitBed.hasExplicit && typeof api.sense.findUtilityBlock !== 'function')
  ) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'sleep_primitive_unavailable',
    };
  }

  let lyingInBed = initialVitals?.isSleeping === true;
  let bedPosition = explicitBed.position;
  let lastFailReason = 'no_bed_found';
  const triedBeds = {};
  const triedDoors = {};

  const moveToBedAndSleep = async (targetPos, knownDist) => {
    const bedCenter = { x: targetPos.x + 0.5, y: targetPos.y + 0.5, z: targetPos.z + 0.5 };
    const dist =
      typeof knownDist === 'number'
        ? knownDist
        : initialVitals?.position
          ? dist3(initialVitals.position, bedCenter)
          : Infinity;

    if (dist > 2.5 && typeof api.actions.moveNear === 'function') {
      let moved = false;
      for (let leg = 0; leg < 3; leg += 1) {
        const moveRes = await api.actions.moveNear({
          position: targetPos,
          distance: 1.5,
          allowOpenDoors,
          bypassBlacklist: true,
          timeoutMs: 8000,
        });
        if (api.aborted) {
          return { status: 'aborted' };
        }
        if (isOk(moveRes)) {
          moved = true;
          break;
        }
        const mReason = String(moveRes?.reason ?? '');
        if (
          mReason === 'out_of_autonomy_radius' ||
          mReason === 'protected_player_structure' ||
          mReason === 'protected_zone' ||
          mReason === 'functional_anchor' ||
          mReason === 'artificial_building' ||
          mReason === 'footing_support' ||
          mReason === 'target_blacklisted'
        ) {
          return { status: 'fatal', reason: mReason };
        }
        if (
          (mReason === 'no_path' ||
            mReason === 'path_timeout' ||
            mReason === 'obstacle_in_path' ||
            mReason === 'step_timeout') &&
          allowOpenDoors
        ) {
          const doorTry = await tryOpenClosedDoor(
            api,
            triedDoors,
            targetPos,
            null,
          );
          if (api.aborted) {
            return { status: 'aborted' };
          }
          if (doorTry.opened) {
            continue;
          }
          if (doorTry.ironBlocked) {
            return { status: 'failed', reason: 'iron_door_blocked' };
          }
        }
        return { status: 'failed', reason: mReason || 'bed_unreachable' };
      }
      if (!moved) {
        return { status: 'failed', reason: 'bed_unreachable' };
      }
    }

    if (safeHostileRadius > 0 && typeof api.sense.findEntity === 'function') {
      const nearThreat = await api.sense.findEntity({
        kind: 'hostileMob',
        maxDistance: safeHostileRadius,
      });
      if (nearThreat && nearThreat.found === true) {
        return {
          status: 'fatal',
          reason: 'monsters_nearby',
          threat: nearThreat.name ?? null,
        };
      }
    }

    if (typeof api.actions.stopMove === 'function') {
      await api.actions.stopMove();
    }
    const sleepRes = await api.actions.sleep({ position: targetPos });
    if (api.aborted) {
      return { status: 'aborted' };
    }

    if (isOk(sleepRes)) {
      return { status: 'sleeping' };
    }

    const sReason = String(sleepRes?.reason ?? 'sleep_failed');
    if (
      sReason === 'not_night_or_thunderstorm' ||
      sReason === 'monsters_nearby' ||
      sReason === 'out_of_autonomy_radius'
    ) {
      const sOut = sleepRes?.output && typeof sleepRes.output === 'object' ? sleepRes.output : sleepRes;
      const detail = typeof sOut?.detail === 'string' && sOut.detail.trim() ? sOut.detail.trim() : undefined;
      const threat = sOut?.threat !== undefined ? sOut.threat : undefined;
      const blockers = Array.isArray(sOut?.blockers) ? sOut.blockers : undefined;
      return {
        status: 'fatal',
        reason: sReason,
        ...(detail !== undefined ? { detail } : {}),
        ...(threat !== undefined ? { threat } : {}),
        ...(blockers !== undefined ? { blockers } : {}),
      };
    }
    return { status: 'failed', reason: sReason };
  };

  if (!lyingInBed) {
    if (explicitBed.position !== null) {
      const stepRes = await moveToBedAndSleep(explicitBed.position, null);
      if (stepRes.status === 'aborted') {
        return { ok: false, outcome: 'aborted', reason: 'aborted', isSleeping: false };
      }
      if (stepRes.status === 'sleeping') {
        lyingInBed = true;
        bedPosition = explicitBed.position;
      } else if (stepRes.status === 'fatal') {
        return {
          ok: false,
          outcome: 'failure',
          reason: stepRes.reason,
          ...(stepRes.detail !== undefined ? { detail: stepRes.detail } : {}),
          ...(stepRes.threat !== undefined ? { threat: stepRes.threat } : {}),
          ...(stepRes.blockers !== undefined ? { blockers: stepRes.blockers } : {}),
          bedPosition: explicitBed.position,
        };
      } else {
        lastFailReason = stepRes.reason || 'sleep_failed';
      }
    } else {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (api.aborted) {
          return { ok: false, outcome: 'aborted', reason: 'aborted', isSleeping: false };
        }

        const excludePositions = [];
        const bKeys = Object.keys(triedBeds);
        for (let i = 0; i < bKeys.length; i += 1) {
          if (triedBeds[bKeys[i]]) excludePositions.push(triedBeds[bKeys[i]]);
        }

        const bed = await api.sense.findUtilityBlock({
          kind: 'bed',
          maxDistance,
          onlyUnoccupied: true,
          excludePositions,
        });
        if (!bed || bed.found !== true || !bed.position) {
          break;
        }

        triedBeds[posKey(bed.position)] = bed.position;
        const stepRes = await moveToBedAndSleep(bed.position, bed.distance);
        if (stepRes.status === 'aborted') {
          return { ok: false, outcome: 'aborted', reason: 'aborted', isSleeping: false };
        }
        if (stepRes.status === 'sleeping') {
          lyingInBed = true;
          bedPosition = bed.position;
          break;
        }
        if (stepRes.status === 'fatal') {
          return {
            ok: false,
            outcome: 'failure',
            reason: stepRes.reason,
            ...(stepRes.detail !== undefined ? { detail: stepRes.detail } : {}),
            ...(stepRes.threat !== undefined ? { threat: stepRes.threat } : {}),
            ...(stepRes.blockers !== undefined ? { blockers: stepRes.blockers } : {}),
            bedPosition: bed.position,
          };
        }
        lastFailReason = stepRes.reason || 'bed_unreachable';
      }
    }
  }

  if (!lyingInBed) {
    return {
      ok: false,
      outcome: 'failure',
      reason: lastFailReason,
      status: lastFailReason,
      isSleeping: false,
      ...(explicitBed.position !== null ? { bedPosition: explicitBed.position } : {}),
    };
  }

  if (!waitUntilMorning) {
    api.log('已上床休眠');
    return {
      ok: true,
      outcome: 'success',
      status: 'sleeping',
      reason: 'sleeping',
      isSleeping: true,
      bedPosition,
    };
  }

  api.log('已上床休眠，守望等待天亮或同伴一同入睡');
  const waitStarted = Date.now();
  const waitDeadline = Math.min(waitStarted + maxWaitMs, scriptStartedAt + 55_000);
  while (!api.aborted && Date.now() < waitDeadline) {
    const v = await api.sense.vitals();
    if (v && v.isSleeping === false) {
      if (!isNightOrStorm(v)) {
        api.log('天亮自然醒来啦');
        return {
          ok: true,
          outcome: 'success',
          status: 'woke_morning',
          reason: 'woke_morning',
          isSleeping: false,
          bedPosition,
        };
      }
      return {
        ok: true,
        outcome: 'success',
        status: 'woke_up',
        reason: 'woke_early',
        isSleeping: false,
        bedPosition,
      };
    }

    if (
      safeHostileRadius > 0 &&
      params?.wakeOnNearbyHostile === true &&
      typeof api.sense.findEntity === 'function'
    ) {
      const threat = await api.sense.findEntity({
        kind: 'hostileMob',
        maxDistance: safeHostileRadius,
      });
      if (threat && threat.found === true) {
        if (typeof api.actions.wake === 'function') {
          await api.actions.wake();
        }
        return {
          ok: false,
          outcome: 'failure',
          status: 'woke_by_threat',
          reason: 'monsters_nearby',
          isSleeping: false,
          threat: threat.name ?? null,
          bedPosition,
        };
      }
    }

    await api.sleep(Math.min(500, Math.max(50, waitDeadline - Date.now())));
  }

  if (api.aborted) {
    return {
      ok: false,
      outcome: 'aborted',
      status: 'aborted',
      reason: 'aborted',
      isSleeping: false,
      bedPosition,
    };
  }

  api.log('仍在床铺安静等候其他玩家入睡或夜晚结束');
  return {
    ok: true,
    outcome: 'success',
    status: 'sleeping_waiting_other_players',
    reason: 'sleeping_waiting_other_players',
    isSleeping: true,
    bedPosition,
  };
}
