/**
 * 内置一次性 Task 脚本：前往指定三维坐标或地标（支持切片行进、受控开门与遇阻脱坑）。
 */

export const meta = {
  name: 'goto_position',
  description: '分段路点移动前往指定坐标或地标（长距离自动按约 36 格切片行进），途经关闭的可开门可受控开启，遇无路支持受控脱坑。',
  params: {
    x: {
      type: 'number',
      description: '目标 X 坐标（亦可直接传 position 对象）',
    },
    y: {
      type: 'number',
      description: '目标 Y 坐标',
    },
    z: {
      type: 'number',
      description: '目标 Z 坐标',
    },
    position: {
      type: 'object',
      description: '可选目标坐标对象 { x, y, z }（优先于独立 x/y/z 字段）',
    },
    distance: {
      type: 'number',
      description: '到达判定水平/空间容差（格，0.5–8，默认 2；支持 tolerance 别名，优先尝试最高精度）',
    },
    timeoutMs: {
      type: 'number',
      default: 45000,
      description: '总行进超时预算（毫秒，1000–55000，默认 45000）',
    },
    allowOpenDoors: {
      type: 'boolean',
      default: true,
      description: '遇无路时是否允许受控开启前方挡路木门（常规寻路默认不经过围栏/栅栏门）',
    },
    allowFenceGates: {
      type: 'boolean',
      default: false,
      description: '是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
    },
    allowEscapePit: {
      type: 'boolean',
      default: true,
      description: '遇无路时是否允许调用受控脱坑',
    },
    allowDig: {
      type: 'boolean',
      default: false,
      description: '是否允许在寻路遇阻时受控挖开障碍方块（默认 false，常规寻路不顺手挖方块；仅确需破障开路时显式传 true）',
    },
    allowPlace: {
      type: 'boolean',
      description: '是否允许在遇断层/沟壑时使用廉价方块搭桥或垫脚通行（默认 false，常规寻路不随手垫方块；仅确需搭桥/垫脚通行时显式传 true，兼容 allowPillar）',
    },
    allowParkour: {
      type: 'boolean',
      default: true,
      description: '是否允许跨 1–2 格窄沟/断层助跑起跳',
    },
    maxDropDown: {
      type: 'number',
      description: '最大允许受控往下跳落的格数（1–8；健康 >=14 时默认 5，否则 3；遇高台无路时可设 5–7 安全下撤）',
    },
  },
};

const MAX_WORLD_HORIZ = 30000000;
const MAX_WORLD_VERT = 10000;
const MAX_INTERMEDIATE_HOP_Y_DELTA = 12;

function clampFinite(raw, fallback, min, max) {
  if (typeof raw === 'string' && raw.trim() === '') return fallback;
  const n = typeof raw === 'number' ? raw : raw === undefined || raw === null ? fallback : Number(raw);
  const safe = Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, safe));
}

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function parseFiniteCoord(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function resolveTargetPosition(params) {
  const raw = params?.position;
  const cand = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : params;
  const x = parseFiniteCoord(cand?.x);
  const y = parseFiniteCoord(cand?.y);
  const z = parseFiniteCoord(cand?.z);
  if (
    x === null ||
    y === null ||
    z === null ||
    Math.abs(x) > MAX_WORLD_HORIZ ||
    Math.abs(z) > MAX_WORLD_HORIZ ||
    Math.abs(y) > MAX_WORLD_VERT
  ) {
    return null;
  }
  return { x, y, z };
}

const WAYPOINT_HOP_BLOCKS = 36;
const FALLBACK_WAYPOINT_HOP_BLOCKS = 18;
const LATERAL_OFFSETS = [0, 6, -6];

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function distXZ(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function computeFinalVerticalTolerance(distance) {
  return distance < 1.44 ? 0.75 : 1.0;
}

function shouldRequireDryLand(vitals, selfPos, target, params) {
  if (params?.requireDryLand === true) return true;
  if (params?.requireDryLand === false) return false;
  return Boolean(
    vitals &&
      vitals.inWater === true &&
      vitals.onGround !== true &&
      selfPos &&
      target &&
      target.y >= selfPos.y + 0.25,
  );
}

function isVitalsOnDryLand(vitals) {
  if (!vitals) return true;
  if (vitals.inWater === true) return false;
  if (vitals.onDryLand === false) return false;
  return true;
}

function isArrivedAtTarget(vitals, target, distance, verticalTolerance, requireDry) {
  const pos = vitals?.position ?? null;
  if (!pos) return false;
  if (distXZ(pos, target) > distance + 1e-6) return false;
  if (Math.abs(pos.y - target.y) > verticalTolerance + 1e-6) return false;
  if (requireDry && !isVitalsOnDryLand(vitals)) return false;
  return true;
}

function isExactArrivedAtTarget(vitals, target, distance, verticalTolerance, requireDry) {
  const pos = vitals?.position ?? null;
  if (!pos) return false;
  if (Math.abs(pos.y - target.y) > Math.min(verticalTolerance, 0.75) + 1e-6) return false;
  if (requireDry && !isVitalsOnDryLand(vitals)) return false;
  if (distance < 0.72) {
    return distXZ(pos, target) <= distance + 1e-6;
  }
  return Math.floor(pos.x) === Math.floor(target.x) && Math.floor(pos.z) === Math.floor(target.z);
}

function computeNextWaypoint(selfPos, target, hopBlocks, lateralOffset) {
  if (!selfPos) {
    return { position: target, isFinalHop: true };
  }
  const dx = target.x - selfPos.x;
  const dy = target.y - selfPos.y;
  const dz = target.z - selfPos.z;
  const horiz = Math.hypot(dx, dz);
  if (!Number.isFinite(horiz)) {
    return { position: null, isFinalHop: false, invalid: true };
  }
  if (horiz <= hopBlocks) {
    return { position: target, isFinalHop: true };
  }
  const ratio = Math.min(1, hopBlocks / horiz);
  const rawStepY = dy * ratio;
  const stepY = Number.isFinite(rawStepY)
    ? Math.max(-MAX_INTERMEDIATE_HOP_Y_DELTA, Math.min(MAX_INTERMEDIATE_HOP_Y_DELTA, rawStepY))
    : 0;
  const perpX = -dz / horiz;
  const perpZ = dx / horiz;
  return {
    position: {
      x: Number((selfPos.x + dx * ratio + perpX * lateralOffset).toFixed(2)),
      y: Number((selfPos.y + stepY).toFixed(2)),
      z: Number((selfPos.z + dz * ratio + perpZ * lateralOffset).toFixed(2)),
    },
    isFinalHop: false,
  };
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

async function tryOpenBlockingDoor(api, triedDoors, preferNear, allowFenceGates = false) {
  if (
    typeof api.sense.findUtilityBlock !== 'function' ||
    typeof api.actions.activateBlock !== 'function'
  ) {
    return { opened: false, ironBlocked: false };
  }
  const excludePositions = [];
  const keys = Object.keys(triedDoors);
  for (let i = 0; i < keys.length; i += 1) {
    if (triedDoors[keys[i]]) {
      excludePositions.push(triedDoors[keys[i]]);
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
      bypassBlacklist: true,
    });
    if (api.aborted) return { opened: false, ironBlocked: false };
  }

  const res = await api.actions.activateBlock({
    position: door.position,
    desiredState: 'open',
  });
  if (res && res.ok !== false && (!res.outcome || res.outcome === 'success')) {
    api.log(`已开启前方门 ${door.name ?? 'door'} 继续行进`);
    return { opened: true, position: door.position, ironBlocked: false };
  }
  return { opened: false, ironBlocked: false };
}

async function tryRecoverBlockedHop(api, state, hopPosition, preVitals = null) {
  if (state.allowOpenDoors) {
    const doorTry = await tryOpenBlockingDoor(api, state.triedDoors, hopPosition, state.allowFenceGates);
    if (api.aborted) return { status: 'aborted' };
    if (doorTry.opened) {
      state.doorsOpened += 1;
      return { status: 'recovered' };
    }
    if (doorTry.ironBlocked) {
      api.log('前方挡路门为铁门（需红石控制），无法手动推开');
      return { status: 'iron_door_blocked' };
    }
  }

  let latestVitals = preVitals;
  if (latestVitals == null && typeof api.sense?.vitals === 'function') {
    try {
      latestVitals = await api.sense.vitals();
    } catch {
      latestVitals = null;
    }
    if (api.aborted) return { status: 'aborted' };
  }
  if (latestVitals?.inWater === true && latestVitals?.onGround !== true) {
    return { status: 'in_water' };
  }

  const now = Date.now();
  if (
    state.allowEscapePit &&
    typeof api.actions.escapePit === 'function' &&
    now - state.lastEscapeAt >= 15000
  ) {
    state.lastEscapeAt = now;
    api.log('坐标寻路受阻，尝试受控脱坑后继续前进');
    const escRes = await api.actions.escapePit({
      targetPosition: hopPosition,
      maxPillars: 6,
      allowHarvest: true,
    });
    if (api.aborted) return { status: 'aborted' };
    const escReason = String(escRes?.reason ?? '');
    const escAction = String(escRes?.action ?? escRes?.output?.action ?? '');
    if (escReason === 'in_water_not_pit' || escAction === 'in_water_not_pit') {
      return { status: 'in_water' };
    }
    if (
      escReason === 'not_trapped' ||
      escReason === 'not_in_pit'
    ) {
      return { status: 'none' };
    }
    const pillars = escRes?.pillarsPlaced ?? escRes?.output?.pillarsPlaced;
    const harvested = escRes?.harvestedBlocks ?? escRes?.output?.harvestedBlocks;
    const escapedFlag = escRes?.escaped ?? escRes?.output?.escaped;
    const didRealEscape =
      escRes &&
      escRes.ok !== false &&
      (!escRes.outcome || escRes.outcome === 'success') &&
      escapedFlag !== false &&
      (escapedFlag === true ||
        Number(pillars ?? 0) > 0 ||
        Number(harvested ?? 0) > 0 ||
        (pillars === undefined && harvested === undefined && escapedFlag === undefined));
    if (didRealEscape) {
      state.escapesUsed += 1;
      return { status: 'recovered' };
    }
  }
  return { status: 'none' };
}

export async function run(api, params) {
  const target = resolveTargetPosition(params);
  if (target === null) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_position',
    };
  }

  const distance = clampFinite(
    params?.distance ?? params?.tolerance ?? params?.arriveRadius,
    2,
    0.5,
    8,
  );
  const finalVerticalTolerance =
    typeof params?.verticalTolerance === 'number' &&
    Number.isFinite(params.verticalTolerance) &&
    params.verticalTolerance > 0
      ? clampFinite(params.verticalTolerance, computeFinalVerticalTolerance(distance), 0.5, 4)
      : computeFinalVerticalTolerance(distance);
  const timeoutMs = clampFinite(params?.timeoutMs, 45000, 1000, 55000);
  const allowOpenDoors = params?.allowOpenDoors !== false;
  const allowFenceGates = params?.allowFenceGates === true;
  const allowEscapePit = params?.allowEscapePit !== false;
  const explicitAllowDig = typeof params?.allowDig === 'boolean' ? params.allowDig : null;
  const explicitAllowPlace =
    typeof params?.allowPlace === 'boolean'
      ? params.allowPlace
      : typeof params?.allowPillar === 'boolean'
        ? params.allowPillar
        : typeof params?.allowBridge === 'boolean'
          ? params.allowBridge
          : null;
  const explicitAllowParkour =
    typeof params?.allowParkour === 'boolean' ? params.allowParkour : null;
  const explicitMaxDropDown =
    params?.maxDropDown !== undefined && params?.maxDropDown !== null
      ? Math.floor(clampFinite(params.maxDropDown, 3, 1, 8))
      : null;

  const deadline = Date.now() + timeoutMs;
  const recoveryState = {
    allowOpenDoors,
    allowFenceGates,
    allowEscapePit,
    triedDoors: {},
    doorsOpened: 0,
    escapesUsed: 0,
    lastEscapeAt: -Infinity,
  };
  let noPathCount = 0;
  let incompleteFinalCount = 0;
  let currentHopBlocks = WAYPOINT_HOP_BLOCKS;
  let lateralIdx = 0;
  let centerRadiusFallbackUsed = false;
  let segmentsCompleted = 0;
  let partialProgressHops = 0;
  let passageChecked = false;
  let passageWaypoints = [];
  let passageIdx = 0;
  let passageUsed = false;
  let passageLegFailures = 0;
  let bestLegDist3 = Infinity;
  let lastLegKey = '';
  let lastFailedPos = null;

  let effectiveTarget = { ...target };
  let targetGroundChecked = false;

  const failOut = (reason, extra = {}) => ({
    ok: false,
    outcome: 'failure',
    reason,
    ...extra,
    position: effectiveTarget,
    doorsOpened: recoveryState.doorsOpened,
    escapesUsed: recoveryState.escapesUsed,
    segmentsCompleted,
  });

  try {
    api.log(
      `开始前往坐标 (${target.x.toFixed(1)}, ${target.y.toFixed(1)}, ${target.z.toFixed(1)})`,
    );

    while (!api.aborted) {
      const remaining = deadline - Date.now();
      const preVitals = await api.sense.vitals();
      if (api.aborted) break;
      const selfPos = preVitals?.position ?? null;
      let needDryLand = shouldRequireDryLand(preVitals, selfPos, effectiveTarget, params);

      if (
        selfPos &&
        (segmentsCompleted === 0
          ? isExactArrivedAtTarget(preVitals, effectiveTarget, distance, finalVerticalTolerance, needDryLand)
          : isArrivedAtTarget(preVitals, effectiveTarget, distance, finalVerticalTolerance, needDryLand))
      ) {
        return {
          ok: true,
          outcome: 'success',
          reason: 'arrived',
          position: effectiveTarget,
          finalPosition: selfPos,
          doorsOpened: recoveryState.doorsOpened,
          escapesUsed: recoveryState.escapesUsed,
          segmentsCompleted,
          ...(passageUsed ? { usedMinePassage: true } : {}),
        };
      }

      if (!(remaining > 0)) {
        return failOut('timeout');
      }

      if (preVitals?.inVehicle === true && preVitals?.inBoat === true) {
        if (
          preVitals.isVehicleDriver !== false &&
          typeof api.actions.steerBoat === 'function'
        ) {
          const boatRes = await api.actions.steerBoat({
            position: effectiveTarget,
            distance: Math.max(distance, 2.5),
            timeoutMs: Math.min(12000, remaining),
            autoDismountAtShore: true,
          });
          if (api.aborted) break;
          const afterBoat = await api.sense.vitals();
          if (api.aborted) break;
          const afterPos = afterBoat?.position ?? null;
          const afterNeedDry = shouldRequireDryLand(afterBoat, afterPos, effectiveTarget, params);
          if (
            afterPos &&
            isArrivedAtTarget(afterBoat, effectiveTarget, distance, finalVerticalTolerance, afterNeedDry)
          ) {
            return {
              ok: true,
              outcome: 'success',
              reason: 'arrived',
              position: effectiveTarget,
              finalPosition: afterPos,
              doorsOpened: recoveryState.doorsOpened,
              escapesUsed: recoveryState.escapesUsed,
              segmentsCompleted: segmentsCompleted + 1,
              usedBoat: true,
            };
          }
          if (afterBoat?.inVehicle === true && typeof api.actions.dismountVehicle === 'function') {
            if (boatRes?.status === 'arrived' || boatRes?.reason === 'boat_blocked_by_shore' || boatRes?.reason === 'boat_steer_timeout') {
              await api.actions.dismountVehicle({});
              if (api.aborted) break;
            }
          }
          segmentsCompleted += 1;
          continue;
        }
        if (
          preVitals.isVehicleDriver === false &&
          typeof api.actions.dismountVehicle === 'function'
        ) {
          await api.actions.dismountVehicle({});
          if (api.aborted) break;
          continue;
        }
      }

      if (
        !passageChecked &&
        selfPos !== null &&
        Math.abs(effectiveTarget.y - selfPos.y) >= 12 &&
        typeof api.sense?.findMineRoute === 'function'
      ) {
        passageChecked = true;
        try {
          const route = await api.sense.findMineRoute({ target: effectiveTarget });
          if (api.aborted) break;
          if (route?.found === true && Array.isArray(route.waypoints) && route.waypoints.length > 0) {
            passageWaypoints = route.waypoints;
            passageIdx = 0;
            passageUsed = true;
            const dirLabel = route.direction === 'down' ? '下井' : '上行';
            const label = route.passage?.label ?? '已知矿道';
            api.log(
              `检测到跨层通行需求，优先沿「${label}」${dirLabel}（共 ${passageWaypoints.length} 个路点）`,
            );
          }
        } catch {
          // 矿道查询异常时不阻塞直接寻路
        }
      }

      while (passageIdx < passageWaypoints.length && selfPos !== null) {
        const wp = passageWaypoints[passageIdx];
        if (distXZ(selfPos, wp) <= 3 && Math.abs(selfPos.y - wp.y) <= 2.5) {
          passageIdx += 1;
          noPathCount = 0;
          passageLegFailures = 0;
        } else {
          break;
        }
      }

      const isPassageLeg = passageIdx < passageWaypoints.length;
      const legTarget = isPassageLeg ? passageWaypoints[passageIdx] : effectiveTarget;
      const curLegKey = `${Math.floor(legTarget.x)},${Math.floor(legTarget.y)},${Math.floor(legTarget.z)}`;
      if (curLegKey !== lastLegKey) {
        lastLegKey = curLegKey;
        bestLegDist3 = selfPos ? dist3(selfPos, legTarget) : Infinity;
        lastFailedPos = null;
      } else if (selfPos && !Number.isFinite(bestLegDist3)) {
        bestLegDist3 = dist3(selfPos, legTarget);
      }
      const distBeforeHop = selfPos ? distXZ(selfPos, legTarget) : null;
      const hop = computeNextWaypoint(
        selfPos,
        legTarget,
        currentHopBlocks,
        LATERAL_OFFSETS[lateralIdx] ?? 0,
      );
      if (hop.invalid || hop.position === null) {
        return failOut('invalid_position');
      }
      const isFinalTargetHop = !isPassageLeg && hop.isFinalHop;
      let hopTargetPos = hop.position;
      if (
        !hop.isFinalHop &&
        typeof api.sense?.findSafeSpot === 'function'
      ) {
        try {
          const sp = await api.sense.findSafeSpot({
            around: hop.position,
            minRadius: 0,
            maxRadius: 3,
            maxYDelta: 6,
            requireAirFeet: true,
            requireLineOfSight: false,
          });
          if (api.aborted) break;
          let snappedUp = false;
          if (
            sp?.found === true &&
            sp.position &&
            Math.abs(sp.position.y - hop.position.y) <= 6 &&
            Math.abs(sp.position.y - selfPos.y) <= 12
          ) {
            hopTargetPos = sp.position;
            snappedUp = true;
          }
          if (!snappedUp && legTarget.y > selfPos.y + 6) {
            const upSp = await api.sense.findSafeSpot({
              around: {
                x: hop.position.x,
                y: Math.min(legTarget.y, hop.position.y + 6),
                z: hop.position.z,
              },
              minRadius: 0,
              maxRadius: 4,
              maxYDelta: 6,
              requireAirFeet: true,
              requireLineOfSight: false,
            });
            if (api.aborted) break;
            if (
              upSp?.found === true &&
              upSp.position &&
              upSp.position.y >= hop.position.y - 4 &&
              upSp.position.y <= selfPos.y + 12
            ) {
              hopTargetPos = upSp.position;
            }
          } else if (!snappedUp && legTarget.y < selfPos.y - 6) {
            const downSp = await api.sense.findSafeSpot({
              around: {
                x: hop.position.x,
                y: Math.max(legTarget.y, hop.position.y - 6),
                z: hop.position.z,
              },
              minRadius: 0,
              maxRadius: 4,
              maxYDelta: 6,
              requireAirFeet: true,
              requireLineOfSight: false,
            });
            if (api.aborted) break;
            if (
              downSp?.found === true &&
              downSp.position &&
              downSp.position.y <= hop.position.y + 4 &&
              downSp.position.y >= selfPos.y - 12
            ) {
              hopTargetPos = downSp.position;
            }
          }
        } catch {
          // 落点预校正失败时沿用几何航点
        }
      }
      if (
        !hop.isFinalHop &&
        !isPassageLeg &&
        hopTargetPos === hop.position &&
        selfPos !== null &&
        typeof api.sense?.resolveGroundAt === 'function'
      ) {
        try {
          const g = await api.sense.resolveGroundAt({ position: hop.position, maxDown: 20 });
          if (api.aborted) break;
          if (
            g?.loaded === true &&
            g.isAirAtTarget === true &&
            g.hasStandableNearTarget === false &&
            typeof g.surfaceY === 'number' &&
            Math.abs(g.surfaceY - selfPos.y) <= 12
          ) {
            hopTargetPos = { x: hop.position.x, y: g.surfaceY, z: hop.position.z };
          }
        } catch {
          // 地面贴合探测失败时沿用原航点
        }
      }
      if (
        isFinalTargetHop &&
        !targetGroundChecked &&
        explicitAllowPlace !== true &&
        typeof api.sense?.resolveGroundAt === 'function'
      ) {
        try {
          const g = await api.sense.resolveGroundAt({ position: effectiveTarget, maxDown: 24 });
          if (api.aborted) break;
          if (g?.loaded === true) {
            targetGroundChecked = true;
            if (
              g.isAirAtTarget === true &&
              g.hasStandableNearTarget === false &&
              typeof g.surfaceY === 'number' &&
              g.surfaceY < effectiveTarget.y - 2
            ) {
              effectiveTarget = { x: effectiveTarget.x, y: g.surfaceY, z: effectiveTarget.z };
              hopTargetPos = effectiveTarget;
              needDryLand = shouldRequireDryLand(preVitals, selfPos, effectiveTarget, params);
              api.log(
                `目标坐标 (${target.x.toFixed(0)}, ${target.y.toFixed(0)}, ${target.z.toFixed(0)}) 位于半空无落脚面，已自动贴合下方真实地面 y=${g.surfaceY}`,
              );
              if (
                selfPos &&
                isArrivedAtTarget(preVitals, effectiveTarget, distance, finalVerticalTolerance, needDryLand)
              ) {
                return {
                  ok: true,
                  outcome: 'success',
                  reason: 'arrived',
                  position: effectiveTarget,
                  finalPosition: selfPos,
                  doorsOpened: recoveryState.doorsOpened,
                  escapesUsed: recoveryState.escapesUsed,
                  segmentsCompleted,
                  ...(passageUsed ? { usedMinePassage: true } : {}),
                };
              }
            }
          }
        } catch {
          // 终点地面贴合探测失败时沿用原终点
        }
      }
      const hopDistance = isFinalTargetHop
        ? distance
        : hop.isFinalHop
          ? 2.5
          : Math.min(Math.max(distance, 2), 3);
      const hopTimeoutMs = Math.max(400, Math.min(12000, remaining));

      const isFloatingDeepWater = preVitals?.inWater === true && preVitals?.onGround !== true;
      const isSteepDirectVertical =
        !isPassageLeg &&
        selfPos !== null &&
        Math.abs(effectiveTarget.y - selfPos.y) >= 15 &&
        distXZ(selfPos, effectiveTarget) <= 12;
      const forceNonDestructiveFirstPass =
        noPathCount === 0 && (isPassageLeg || isSteepDirectVertical);
      const useAllowDig = forceNonDestructiveFirstPass ? false : explicitAllowDig === true;
      const useAllowPlace = forceNonDestructiveFirstPass ? false : explicitAllowPlace === true;
      const hpNow =
        typeof preVitals?.health === 'number' && Number.isFinite(preVitals.health)
          ? preVitals.health
          : 0;
      const escalatedDropDown = !isFloatingDeepWater
        ? noPathCount >= 2
          ? hpNow >= 16
            ? 7
            : hpNow >= 12
              ? 5
              : undefined
          : noPathCount >= 1
            ? hpNow >= 14
              ? 5
              : undefined
            : undefined
        : undefined;
      const stepMaxDropDown = explicitMaxDropDown ?? escalatedDropDown;
      const stepRes = await api.actions.moveNear({
        position: hopTargetPos,
        distance: hopDistance,
        allowOpenDoors,
        ...(allowFenceGates ? { allowFenceGates: true } : {}),
        bypassBlacklist: true,
        ...(isFinalTargetHop
          ? {
              precisionFirst: true,
              verticalTolerance: finalVerticalTolerance,
              ...(needDryLand ? { requireDryLand: true } : {}),
            }
          : { verticalTolerance: isPassageLeg ? 2.5 : 4, finalPosition: effectiveTarget }),
        ...(useAllowPlace
          ? { allowPlace: true, maxScaffoldBlocks: explicitAllowPlace === true ? 6 : 3 }
          : {}),
        ...(useAllowDig ? { allowDig: true } : {}),
        ...(explicitAllowParkour !== null ? { allowParkour: explicitAllowParkour } : {}),
        ...(stepMaxDropDown !== undefined ? { maxDropDown: stepMaxDropDown } : {}),
        timeoutMs: hopTimeoutMs,
      });
      if (api.aborted) break;

      if (stepRes && stepRes.ok !== false && (!stepRes.outcome || stepRes.outcome === 'success')) {
        segmentsCompleted += 1;
        currentHopBlocks = WAYPOINT_HOP_BLOCKS;
        lateralIdx = 0;
        centerRadiusFallbackUsed = false;
        noPathCount = 0;
        const postVitals = await api.sense.vitals();
        if (api.aborted) break;
        const postPos = postVitals?.position ?? null;
        const postNeedDry =
          needDryLand || shouldRequireDryLand(postVitals, postPos, effectiveTarget, params);
        if (
          postPos &&
          isArrivedAtTarget(postVitals, effectiveTarget, distance, finalVerticalTolerance, postNeedDry)
        ) {
          return {
            ok: true,
            outcome: 'success',
            reason: 'arrived',
            position: effectiveTarget,
            finalPosition: postPos,
            doorsOpened: recoveryState.doorsOpened,
            escapesUsed: recoveryState.escapesUsed,
            segmentsCompleted,
            ...(passageUsed ? { usedMinePassage: true } : {}),
          };
        }
        if (isPassageLeg) {
          if (
            postPos &&
            distXZ(postPos, legTarget) <= 3 &&
            Math.abs(postPos.y - legTarget.y) <= 2.5
          ) {
            passageIdx += 1;
            passageLegFailures = 0;
            continue;
          }
          if (hop.isFinalHop) {
            passageLegFailures += 1;
            if (passageLegFailures >= 2) {
              api.log('已知矿道路点未抵达，回退直接寻路');
              passageWaypoints = [];
              passageIdx = 0;
              passageLegFailures = 0;
              noPathCount = 0;
            }
            await api.sleep(150);
            continue;
          }
          continue;
        }
        if (hop.isFinalHop) {
          if (!postPos && (!postNeedDry || isVitalsOnDryLand(postVitals))) {
            return {
              ok: true,
              outcome: 'success',
              reason: 'arrived',
              position: effectiveTarget,
              finalPosition: null,
              doorsOpened: recoveryState.doorsOpened,
              escapesUsed: recoveryState.escapesUsed,
              segmentsCompleted,
              ...(passageUsed ? { usedMinePassage: true } : {}),
            };
          }
          incompleteFinalCount += 1;
          if (incompleteFinalCount >= 2) {
            return failOut(
              postNeedDry && !isVitalsOnDryLand(postVitals) ? 'target_not_dry_land' : 'no_path',
              { finalPosition: postPos },
            );
          }
          await api.sleep(150);
          continue;
        }
        continue;
      }

      const reason = String(stepRes?.reason ?? '');
      if (stepRes?.outcome === 'invalidated' || reason === 'invalidated') {
        return failOut('invalidated', { detail: stepRes?.detail ?? null });
      }
      if (reason === 'target_not_dry_land' || reason === 'require_dry_land_not_met') {
        return failOut('target_not_dry_land', { detail: stepRes?.detail ?? null });
      }

      if (reason === 'out_of_autonomy_radius') {
        if (!hop.isFinalHop && (LATERAL_OFFSETS[lateralIdx] ?? 0) !== 0) {
          if (lateralIdx + 1 < LATERAL_OFFSETS.length) {
            lateralIdx += 1;
            continue;
          }
          if (!centerRadiusFallbackUsed) {
            centerRadiusFallbackUsed = true;
            lateralIdx = 0;
            const centerHop = computeNextWaypoint(selfPos, effectiveTarget, currentHopBlocks, 0);
            const rec = await tryRecoverBlockedHop(
              api,
              recoveryState,
              centerHop.position ?? effectiveTarget,
              preVitals,
            );
            if (rec.status === 'aborted') break;
            if (rec.status === 'iron_door_blocked') return failOut('iron_door_blocked');
            if (rec.status === 'recovered') {
              noPathCount = 0;
              currentHopBlocks = WAYPOINT_HOP_BLOCKS;
              lateralIdx = 0;
              continue;
            }
            if (noPathCount < 1) {
              noPathCount += 1;
              continue;
            }
          }
        }
        return failOut(reason, { detail: stepRes?.detail ?? null });
      }

      if (
        reason === 'fence_gate_blocked' &&
        isFinalTargetHop &&
        !allowFenceGates
      ) {
        return failOut('fence_gate_blocked', {
          detail:
            '目标位于围栏/栅栏门内，常规寻路默认不经过围栏；若明确要进去请传 allowFenceGates: true 或先用 interact_block 打开栅栏门',
        });
      }
      if (
        reason === 'protected_player_structure' ||
        reason === 'protected_zone' ||
        reason === 'functional_anchor' ||
        reason === 'artificial_building' ||
        reason === 'footing_support' ||
        reason === 'target_blacklisted'
      ) {
        return failOut(reason, { detail: stepRes?.detail ?? null });
      }

      if (reason === 'recovering') {
        await api.sleep(300);
        continue;
      }

      const postVitals = await api.sense.vitals();
      if (api.aborted) break;
      const postPos = postVitals?.position ?? null;
      const postNeedDry =
        needDryLand || shouldRequireDryLand(postVitals, postPos, effectiveTarget, params);
      if (
        postPos &&
        isArrivedAtTarget(postVitals, effectiveTarget, distance, finalVerticalTolerance, postNeedDry)
      ) {
        return {
          ok: true,
          outcome: 'success',
          reason: 'arrived',
          position: effectiveTarget,
          finalPosition: postPos,
          doorsOpened: recoveryState.doorsOpened,
          escapesUsed: recoveryState.escapesUsed,
          segmentsCompleted,
          ...(passageUsed ? { usedMinePassage: true } : {}),
        };
      }

      if (
        isPassageLeg &&
        postPos &&
        distXZ(postPos, legTarget) <= 3 &&
        Math.abs(postPos.y - legTarget.y) <= 2.5
      ) {
        passageIdx += 1;
        passageLegFailures = 0;
        noPathCount = 0;
        currentHopBlocks = WAYPOINT_HOP_BLOCKS;
        lateralIdx = 0;
        continue;
      }

      const distAfterHop = postPos ? distXZ(postPos, legTarget) : null;
      const dist3After = postPos ? dist3(postPos, legTarget) : null;
      const improved3d = dist3After !== null && dist3After <= bestLegDist3 - 1.5;
      const madeFrontierProgress =
        improved3d &&
        (!hop.isFinalHop || partialProgressHops < 4);
      if (madeFrontierProgress) {
        bestLegDist3 = dist3After;
        if (hop.isFinalHop) partialProgressHops += 1;
        segmentsCompleted += 1;
        currentHopBlocks = WAYPOINT_HOP_BLOCKS;
        lateralIdx = 0;
        centerRadiusFallbackUsed = false;
        noPathCount = 0;
        lastFailedPos = null;
        continue;
      }

      const isTimeoutLike =
        reason === 'path_timeout' ||
        reason === 'step_timeout' ||
        reason === 'timeout' ||
        stepRes?.outcome === 'timeout' ||
        stepRes?.pathTimeout === true ||
        stepRes?.output?.pathTimeout === true ||
        reason.startsWith('超时未到达') ||
        reason.startsWith('寻路结束但未到达');
      const isBlockedOrTimeout =
        reason === 'no_path' || reason === 'obstacle_in_path' || isTimeoutLike;
      if (isBlockedOrTimeout) {
        if (!hop.isFinalHop) {
          if (currentHopBlocks > FALLBACK_WAYPOINT_HOP_BLOCKS) {
            currentHopBlocks = FALLBACK_WAYPOINT_HOP_BLOCKS;
            continue;
          }
          if (lateralIdx + 1 < LATERAL_OFFSETS.length) {
            lateralIdx += 1;
            continue;
          }
        }

        noPathCount += 1;
        if (isPassageLeg) {
          passageLegFailures += 1;
          if (passageLegFailures >= 2) {
            api.log('已知矿道路点受阻，回退直接寻路');
            passageWaypoints = [];
            passageIdx = 0;
            passageLegFailures = 0;
            noPathCount = 0;
            currentHopBlocks = WAYPOINT_HOP_BLOCKS;
            lateralIdx = 0;
            await api.sleep(150);
            continue;
          }
        }
        const rec = await tryRecoverBlockedHop(api, recoveryState, hop.position, postVitals ?? preVitals);
        if (rec.status === 'aborted') break;
        if (rec.status === 'iron_door_blocked') return failOut('iron_door_blocked');
        if (rec.status === 'recovered') {
          noPathCount = 0;
          currentHopBlocks = WAYPOINT_HOP_BLOCKS;
          lateralIdx = 0;
          continue;
        }

        const postHp =
          typeof (postVitals ?? preVitals)?.health === 'number' &&
          Number.isFinite((postVitals ?? preVitals).health)
            ? (postVitals ?? preVitals).health
            : 0;
        const postVitalsNow = postVitals ?? preVitals;
        const canTryControlledDrop =
          explicitMaxDropDown === null &&
          !(postVitalsNow?.inWater === true && postVitalsNow?.onGround !== true) &&
          postHp >= 12 &&
          !isTimeoutLike;
        if (
          lastFailedPos !== null &&
          postPos !== null &&
          dist3(lastFailedPos, postPos) < 1.5 &&
          noPathCount >= 1 &&
          isTimeoutLike
        ) {
          return failOut('path_timeout');
        }
        lastFailedPos = postPos;
        const maxNoPathAttempts = canTryControlledDrop ? 3 : 2;
        if (noPathCount >= maxNoPathAttempts) {
          return failOut(isTimeoutLike ? 'path_timeout' : 'no_path');
        }
        await api.sleep(300);
        continue;
      }

      await api.sleep(150);
    }

    return failOut('aborted', { outcome: 'aborted' });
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
