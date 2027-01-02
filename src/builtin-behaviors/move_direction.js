export const meta = {
  name: 'move_direction',
  description: '按指定罗盘方位朝直线方向移动定长步数（支持分段推进与优先找干燥地面），纯粹移动不混采集与建造。',
  params: {
    direction: {
      type: 'string',
      default: 'forward',
      description: '行进方向：north/south/east/west/northeast/northwest/southeast/southwest 或中文方位，forward 为当前朝向，down/下 为顺梯子/安全下高台，up/上 为沿身旁梯子/脚手架向上攀爬',
    },
    steps: {
      type: 'number',
      description: '期望前进格数（1–64，默认 24；兼容 blocks/distance 或 duration 秒数别名）',
    },
    preferDryLand: {
      type: 'boolean',
      default: true,
      description: '是否尽量向干燥可站立地面落点推进',
    },
    maxDropDown: {
      type: 'number',
      description: '可选：最大允许受控往下跳落格数（1–8）',
    },
    allowParkour: {
      type: 'boolean',
      default: true,
      description: '可选：是否允许跨 1–2 格窄沟起跳',
    },
    allowDig: {
      type: 'boolean',
      default: false,
      description: '可选：是否允许在遇阻时挖开障碍方块（默认 false，常规移动不顺手挖方块；仅确需破障开路时显式传 true）',
    },
    allowPlace: {
      type: 'boolean',
      default: false,
      description: '可选：是否允许在遇断层/沟壑时使用廉价方块搭桥或垫脚通行（默认 false，常规移动不随手垫方块；仅确需搭桥/垫脚通行时显式传 true）',
    },
  },
};

const DIR_MAP = {
  n: [0, -1], north: [0, -1], 北: [0, -1],
  s: [0, 1], south: [0, 1], 南: [0, 1],
  e: [1, 0], east: [1, 0], 东: [1, 0],
  w: [-1, 0], west: [-1, 0], 西: [-1, 0],
  ne: [0.707, -0.707], northeast: [0.707, -0.707], 东北: [0.707, -0.707],
  nw: [-0.707, -0.707], northwest: [-0.707, -0.707], 西北: [-0.707, -0.707],
  se: [0.707, 0.707], southeast: [0.707, 0.707], 东南: [0.707, 0.707],
  sw: [-0.707, 0.707], southwest: [-0.707, 0.707], 西南: [-0.707, 0.707],
};
const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const fl = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.moveNear !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'move_primitive_unavailable' };
  }
  const vStart = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (api.aborted || !vStart?.position) {
    return { ok: false, outcome: api.aborted ? 'aborted' : 'failure', reason: api.aborted ? 'aborted' : 'self_position_missing' };
  }

  const rawDir = String(p.direction ?? 'forward').trim().toLowerCase();
  let vec = DIR_MAP[rawDir] || null;
  if (!vec) {
    const yaw = typeof vStart.yaw === 'number' && Number.isFinite(vStart.yaw) ? vStart.yaw : 0;
    vec = [-Math.sin(yaw), -Math.cos(yaw)];
  }
  const hasStepParam =
    p.steps !== undefined ||
    p.blocks !== undefined ||
    p.distance !== undefined;
  const durationSteps =
    !hasStepParam && typeof p.duration === 'number' && Number.isFinite(p.duration) && p.duration > 0
      ? Math.max(1, Math.min(24, Math.round(p.duration * 4)))
      : null;
  const totalSteps = Math.max(
    1,
    Math.min(
      64,
      Math.floor(Number(p.steps ?? p.blocks ?? p.distance ?? durationSteps ?? 24) || 24),
    ),
  );
  const explicitPreferDryLand = p.preferDryLand === true;
  const preferDryLand = explicitPreferDryLand;
  const allowOpenDoors = p.allowOpenDoors !== false;
  const explicitAllowParkour =
    typeof p.allowParkour === 'boolean' ? p.allowParkour : null;
  const explicitMaxDropDown =
    p.maxDropDown !== undefined && p.maxDropDown !== null && Number.isFinite(Number(p.maxDropDown))
      ? Math.max(1, Math.min(8, Math.floor(Number(p.maxDropDown))))
      : null;
  const explicitAllowDig = typeof p.allowDig === 'boolean' ? p.allowDig : null;
  const explicitAllowPlace = typeof p.allowPlace === 'boolean' ? p.allowPlace : null;
  const startPos = vStart.position;
  const knownHp =
    typeof vStart.health === 'number' && Number.isFinite(vStart.health) ? vStart.health : null;

  const CLIMBABLE_NAMES = new Set(['ladder', 'vine', 'scaffolding', 'twisting_vines', 'twisting_vines_plant', 'weeping_vines', 'weeping_vines_plant']);
  const isAirLike = (blk) => {
    if (!blk || blk.found !== true) return false;
    const n = String(blk.name ?? '').toLowerCase();
    return n === 'air' || n === 'cave_air' || n === 'void_air' || blk.boundingBox === 'empty';
  };
  const inspectAt = async (x, y, z) => {
    if (typeof api.sense.inspectBlock !== 'function') return null;
    try { return await api.sense.inspectBlock({ position: { x, y, z } }); } catch { return null; }
  };
  const findNearbyClimbableColumns = async (mode) => {
    if (typeof api.sense.inspectBlock !== 'function') return [];
    const fx = Math.floor(startPos.x);
    const fy = Math.floor(startPos.y);
    const fz = Math.floor(startPos.z);
    const probes = [
      [fx, fy, fz],
      [fx, fy - 1, fz],
      ...(mode === 'up' ? [[fx, fy + 1, fz]] : []),
      [fx + 1, fy, fz],
      [fx - 1, fy, fz],
      [fx, fy, fz + 1],
      [fx, fy, fz - 1],
      ...(mode === 'down'
        ? [
            [fx + 1, fy - 1, fz],
            [fx - 1, fy - 1, fz],
            [fx, fy - 1, fz + 1],
            [fx, fy - 1, fz - 1],
          ]
        : []),
    ];
    const seenCols = new Map();
    let orderIndex = 0;
    for (const [px, py, pz] of probes) {
      if (api.aborted) break;
      const ck = `${px},${pz}`;
      if (seenCols.has(ck)) continue;
      const blk = await inspectAt(px, py, pz);
      const n = String(blk?.name ?? '').toLowerCase().replace(/^minecraft:/, '');
      if (blk?.found === true && CLIMBABLE_NAMES.has(n)) {
        seenCols.set(ck, { x: px, y: py, z: pz, name: n, orderIndex });
        orderIndex += 1;
      }
    }
    return [...seenCols.values()];
  };

  if (rawDir === 'up' || rawDir === '上' || rawDir === '上去' || rawDir === 'climb' || rawDir === 'ascend') {
    const maxClimb = hasStepParam ? totalSteps : 24;
    let curPos = startPos;
    let remainingClimb = maxClimb;
    let activeCol = null;
    let lastUpMv = null;
    for (let seg = 0; seg < 4 && remainingClimb > 0 && !api.aborted; seg += 1) {
      const fy = Math.floor(curPos.y);
      let col = null;
      let topY = fy;
      let effectiveTopY = fy;
      let hitOutOfRange = false;
      if (seg === 0) {
        const cols = await findNearbyClimbableColumns('up');
        if (api.aborted) {
          return { ok: false, outcome: 'aborted', reason: 'aborted', movedBlocks: Number(Math.max(0, curPos.y - startPos.y).toFixed(1)), position: fl(curPos) };
        }
        if (cols.length === 0) {
          return {
            ok: false,
            outcome: 'failure',
            status: 'move_failed',
            reason: 'no_climbable_up',
            detail: '身边没有梯子、藤蔓或脚手架可向上攀爬，可先放脚手架或梯子再向上',
            direction: 'up',
            movedBlocks: 0,
            position: fl(startPos),
          };
        }
        const upwardCols = [];
        for (const c of cols) {
          if (api.aborted) break;
          const baseScanY = Math.max(fy, c.y);
          let colTopY = c.y;
          let colHitOor = false;
          let hitClimbableAtOrAboveBase = false;
          const startBlk = await inspectAt(c.x, baseScanY, c.z);
          const startName = String(startBlk?.name ?? '').toLowerCase().replace(/^minecraft:/, '');
          if (startBlk?.found === true && CLIMBABLE_NAMES.has(startName)) {
            colTopY = baseScanY;
            hitClimbableAtOrAboveBase = true;
          } else if (startBlk?.found !== true && startBlk?.reason === 'out_of_range') {
            colHitOor = true;
          }
          if (hitClimbableAtOrAboveBase) {
            for (let dy = 1; dy <= remainingClimb; dy += 1) {
              if (api.aborted) break;
              const blk = await inspectAt(c.x, baseScanY + dy, c.z);
              const n = String(blk?.name ?? '').toLowerCase().replace(/^minecraft:/, '');
              if (blk?.found === true && CLIMBABLE_NAMES.has(n)) {
                colTopY = baseScanY + dy;
              } else {
                if (blk?.found !== true && blk?.reason === 'out_of_range') {
                  colHitOor = true;
                }
                break;
              }
            }
          }
          let colEffTopY = colTopY;
          if (!colHitOor && c.name === 'scaffolding' && colTopY >= fy) {
            const aboveFeet = await inspectAt(c.x, colTopY + 1, c.z);
            const aboveHead = await inspectAt(c.x, colTopY + 2, c.z);
            if (isAirLike(aboveFeet) && isAirLike(aboveHead)) {
              colEffTopY = colTopY + 1;
            }
          }
          if (colEffTopY > fy) {
            upwardCols.push({
              ...c,
              topY: colTopY,
              effectiveTopY: colEffTopY,
              hitOutOfRange: colHitOor,
              horizDist: Math.hypot(c.x + 0.5 - curPos.x, c.z + 0.5 - curPos.z),
            });
          }
        }
        if (api.aborted) {
          return { ok: false, outcome: 'aborted', reason: 'aborted', movedBlocks: Number(Math.max(0, curPos.y - startPos.y).toFixed(1)), position: fl(curPos) };
        }
        if (upwardCols.length === 0) {
          return {
            ok: false,
            outcome: 'failure',
            status: 'move_failed',
            reason: 'no_climbable_up',
            detail: '身边梯子/脚手架已到顶端，上方没有可继续攀爬的格位',
            direction: 'up',
            movedBlocks: 0,
            position: fl(startPos),
          };
        }
        upwardCols.sort((a, b) => a.horizDist - b.horizDist || b.effectiveTopY - a.effectiveTopY || a.orderIndex - b.orderIndex);
        col = upwardCols[0];
        topY = col.topY;
        effectiveTopY = col.effectiveTopY;
        hitOutOfRange = col.hitOutOfRange;
        activeCol = { x: col.x, z: col.z, name: col.name };
      } else {
        col = activeCol;
        if (!col) break;
        const curBlk = await inspectAt(col.x, fy, col.z);
        const curName = String(curBlk?.name ?? '').toLowerCase().replace(/^minecraft:/, '');
        if (!(curBlk?.found === true && CLIMBABLE_NAMES.has(curName))) break;
        for (let dy = 1; dy <= remainingClimb; dy += 1) {
          if (api.aborted) break;
          const blk = await inspectAt(col.x, fy + dy, col.z);
          const n = String(blk?.name ?? '').toLowerCase().replace(/^minecraft:/, '');
          if (blk?.found === true && CLIMBABLE_NAMES.has(n)) {
            topY = fy + dy;
          } else {
            if (blk?.found !== true && blk?.reason === 'out_of_range') {
              hitOutOfRange = true;
            }
            break;
          }
        }
        effectiveTopY = topY;
        if (!hitOutOfRange && col.name === 'scaffolding' && topY >= fy) {
          const aboveFeet = await inspectAt(col.x, topY + 1, col.z);
          const aboveHead = await inspectAt(col.x, topY + 2, col.z);
          if (isAirLike(aboveFeet) && isAirLike(aboveHead)) {
            effectiveTopY = topY + 1;
          }
        }
        if (effectiveTopY <= fy) break;
      }

      let targetUpPos = { x: col.x + 0.5, y: effectiveTopY, z: col.z + 0.5 };
      if (!hitOutOfRange && col.name === 'ladder') {
        let exitFound = null;
        for (const ey of [topY + 1, topY]) {
          for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const ex = col.x + dx;
            const ez = col.z + dz;
            const flr = await inspectAt(ex, ey - 1, ez);
            const feet = await inspectAt(ex, ey, ez);
            const head = await inspectAt(ex, ey + 1, ez);
            if (flr?.found === true && flr.boundingBox === 'block' && isAirLike(feet) && isAirLike(head)) {
              exitFound = { x: ex + 0.5, y: ey, z: ez + 0.5 };
              break;
            }
          }
          if (exitFound) break;
        }
        if (exitFound) targetUpPos = exitFound;
      }
      lastUpMv = await api.actions.moveNear({
        position: targetUpPos,
        distance: 0.9,
        verticalTolerance: 0.6,
        precisionFirst: true,
        allowOpenDoors,
        ...(explicitAllowDig === true ? { allowDig: true } : {}),
        ...(explicitAllowPlace === true ? { allowPlace: true, maxScaffoldBlocks: 6 } : {}),
        bypassBlacklist: true,
        timeoutMs: 15000,
      });
      const vAfterSeg = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      const afterPos = vAfterSeg?.position ?? curPos;
      const segClimbed = afterPos.y - curPos.y;
      if (segClimbed < 0.8) {
        curPos = afterPos;
        break;
      }
      remainingClimb -= Math.round(segClimbed);
      curPos = afterPos;
      if (!hitOutOfRange || remainingClimb <= 0) break;
    }
    const climbed = curPos.y - startPos.y;
    const upOk = climbed >= 0.8;
    return {
      ok: upOk,
      outcome: upOk ? 'success' : 'failure',
      status: upOk ? 'moved' : 'move_failed',
      ...(upOk ? {} : { reason: lastUpMv?.reason || 'no_path', detail: lastUpMv?.detail || '沿梯子或脚手架向上攀爬受阻' }),
      direction: 'up',
      movedBlocks: Number(Math.max(0, climbed).toFixed(1)),
      position: fl(curPos),
    };
  }

  if (rawDir === 'down' || rawDir === '下' || rawDir === '下来' || rawDir === 'descend') {
    const cols = await findNearbyClimbableColumns('down');
    if (cols.length > 0 && !api.aborted) {
      const maxDesc = hasStepParam ? totalSteps : 24;
      let curDownPos = startPos;
      let remainingDesc = maxDesc;
      let activeDownCol = null;
      let lastDownMv = null;
      for (let seg = 0; seg < 4 && remainingDesc > 0 && !api.aborted; seg += 1) {
        const fy = Math.floor(curDownPos.y);
        let col = null;
        let bottomY = fy;
        let hitOutOfRange = false;
        if (seg === 0) {
          const downCols = [];
          for (const c of cols) {
            if (api.aborted) break;
            let colBottomY = fy;
            let colHitOor = false;
            let sawClimbableInCol = c.y === fy || c.y === fy - 1;
            for (let dy = 1; dy <= remainingDesc; dy += 1) {
              if (api.aborted) break;
              const probeY = fy - dy;
              const blk = await inspectAt(c.x, probeY, c.z);
              const n = String(blk?.name ?? '').toLowerCase().replace(/^minecraft:/, '');
              if (blk?.found === true && CLIMBABLE_NAMES.has(n)) {
                sawClimbableInCol = true;
                colBottomY = probeY;
              } else if (blk?.found === true && isAirLike(blk)) {
                colBottomY = probeY;
              } else {
                if (blk?.found !== true && blk?.reason === 'out_of_range') {
                  colHitOor = true;
                }
                break;
              }
            }
            if (colBottomY < fy && sawClimbableInCol) {
              downCols.push({
                ...c,
                bottomY: colBottomY,
                hitOutOfRange: colHitOor,
                horizDist: Math.hypot(c.x + 0.5 - curDownPos.x, c.z + 0.5 - curDownPos.z),
              });
            }
          }
          downCols.sort((a, b) => a.horizDist - b.horizDist || a.bottomY - b.bottomY || a.orderIndex - b.orderIndex);
          if (downCols.length === 0) break;
          col = downCols[0];
          bottomY = col.bottomY;
          hitOutOfRange = col.hitOutOfRange;
          activeDownCol = { x: col.x, z: col.z };
        } else {
          col = activeDownCol;
          if (!col) break;
          let sawClimbableInCol = false;
          for (let dy = 1; dy <= remainingDesc; dy += 1) {
            if (api.aborted) break;
            const probeY = fy - dy;
            const blk = await inspectAt(col.x, probeY, col.z);
            const n = String(blk?.name ?? '').toLowerCase().replace(/^minecraft:/, '');
            if (blk?.found === true && CLIMBABLE_NAMES.has(n)) {
              sawClimbableInCol = true;
              bottomY = probeY;
            } else if (blk?.found === true && isAirLike(blk)) {
              bottomY = probeY;
            } else {
              if (blk?.found !== true && blk?.reason === 'out_of_range') {
                hitOutOfRange = true;
              }
              break;
            }
          }
          if (!(bottomY < fy && sawClimbableInCol)) break;
        }
        lastDownMv = await api.actions.moveNear({
          position: { x: col.x + 0.5, y: bottomY, z: col.z + 0.5 },
          distance: 0.85,
          verticalTolerance: seg === 0 && !hitOutOfRange ? 1.0 : 0.6,
          allowOpenDoors,
          bypassBlacklist: true,
          timeoutMs: 12000,
        });
        const vAfterCol = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
        const endPosCol = vAfterCol?.position ?? curDownPos;
        const segDropped = curDownPos.y - endPosCol.y;
        curDownPos = endPosCol;
        if (segDropped < 0.8) break;
        remainingDesc -= Math.round(segDropped);
        if (!hitOutOfRange || remainingDesc <= 0) break;
      }
      const droppedCol = startPos.y - curDownPos.y;
      if (droppedCol >= 0.8) {
        return {
          ok: true,
          outcome: 'success',
          status: 'moved',
          direction: 'down',
          movedBlocks: Number(Math.max(0, droppedCol).toFixed(1)),
          position: fl(curDownPos),
        };
      }
      if (isOk(lastDownMv) && droppedCol < 0.8) {
        // 零位移假成功不直接返回 ok，继续走下方安全低处兜底
      }
    }
    const dropCap =
      explicitMaxDropDown ?? (knownHp !== null ? (knownHp >= 16 ? 7 : knownHp >= 12 ? 5 : 3) : 3);
    let lowerPos = null;
    if (typeof api.sense.findSafeSpot === 'function') {
      for (const dropBias of [4, 7]) {
        for (const maxR of [3, 6, 8]) {
          const sp = await api.sense.findSafeSpot({
            around: { x: startPos.x, y: startPos.y - dropBias, z: startPos.z },
            minRadius: 1,
            maxRadius: maxR,
            maxYDelta: 4,
            requireAirFeet: true,
            requireLineOfSight: false,
          });
          if (api.aborted) break;
          if (sp?.found && sp.position && sp.position.y <= startPos.y - 2) {
            lowerPos = sp.position;
            break;
          }
        }
        if (lowerPos || api.aborted) break;
      }
    }
    if (api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', movedBlocks: 0, position: fl(startPos) };
    }
    if (!lowerPos) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'no_safe_lower_ground',
        detail: '脚下附近未找到安全低处落脚点，可先用 place_blocks(pattern="stairs") 搭下行梯',
        direction: 'down',
        position: fl(startPos),
      };
    }
    const downPlaceAllowed = explicitAllowPlace ?? true;
    const downMv = await api.actions.moveNear({
      position: lowerPos,
      distance: 1.5,
      verticalTolerance: 2,
      allowOpenDoors,
      ...(explicitAllowDig === true ? { allowDig: true } : {}),
      allowPlace: downPlaceAllowed,
      ...(downPlaceAllowed ? { maxScaffoldBlocks: explicitAllowPlace === true ? 6 : 3 } : {}),
      maxDropDown: dropCap,
      ...(explicitAllowParkour !== null ? { allowParkour: explicitAllowParkour } : {}),
      bypassBlacklist: true,
      timeoutMs: 12000,
    });
    const vAfter = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    const endPos = vAfter?.position ?? startPos;
    const dropped = startPos.y - endPos.y;
    const downOk = dropped >= 1.5 || isOk(downMv);
    return {
      ok: downOk,
      outcome: downOk ? 'success' : 'failure',
      status: downOk ? 'moved' : 'move_failed',
      ...(downOk
        ? {}
        : {
            reason: downMv?.reason || 'no_path',
            detail: '当前血量或周围落差限制下暂无法直接跳下，可用 place_blocks(pattern="stairs") 搭下行梯或提高 maxDropDown',
          }),
      direction: 'down',
      movedBlocks: Number(Math.max(0, dropped).toFixed(1)),
      position: fl(endPos),
    };
  }

  let movedSteps = 0;
  let curPos = startPos;
  let lastReason = '';

  const hops = Math.max(1, Math.ceil(totalSteps / 18));
  for (let h = 0; h < hops && movedSteps < totalSteps && !api.aborted; h++) {
    const remain = totalSteps - movedSteps;
    const step = Math.min(18, remain);
    let cand = {
      x: Number((curPos.x + vec[0] * step).toFixed(2)),
      y: curPos.y,
      z: Number((curPos.z + vec[1] * step).toFixed(2)),
    };
    // 防止水域/河岸旁 findSafeSpot 把前方目标吸回脚边或身后岸边造成过河回弹
    const isForwardEnough = (pt, minFwd) =>
      (pt.x - curPos.x) * vec[0] + (pt.z - curPos.z) * vec[1] >= minFwd;
    if (step >= 4 && typeof api.sense.findSafeSpot === 'function') {
      const sp = await api.sense.findSafeSpot({
        around: cand,
        minRadius: 0,
        maxRadius: Math.min(4, Math.floor(step / 2)),
        maxYDelta: 8,
        avoidSelfRadius: 1.5,
        requireAirFeet: true,
        requireLineOfSight: false,
      });
      if (api.aborted) break;
      if (
        sp?.found &&
        sp.position &&
        Math.abs(sp.position.y - curPos.y) <= 8 &&
        isForwardEnough(sp.position, Math.max(1.5, step * 0.35))
      ) {
        cand = sp.position;
      }
    }
    const moveDist = step <= 1 ? 0.6 : step <= 2 ? 1.75 : step <= 3 ? 1.8 : 2.2;
    const minProgress = Math.min(2, step * 0.5);
    const defaultDropDown =
      !(vStart?.inWater === true && vStart?.onGround !== true)
        ? knownHp !== null && knownHp >= 14
          ? 5
          : 3
        : null;
    const baseMaxDropDown = explicitMaxDropDown ?? defaultDropDown;
    const baseMoveArgs = {
      position: cand,
      distance: moveDist,
      verticalTolerance: 3,
      precisionFirst: true,
      allowOpenDoors,
      bypassBlacklist: true,
      ...(explicitAllowDig === true ? { allowDig: true } : {}),
      ...(explicitAllowPlace === true ? { allowPlace: true, maxScaffoldBlocks: 6 } : {}),
      ...(baseMaxDropDown !== null ? { maxDropDown: baseMaxDropDown } : {}),
      allowParkour: explicitAllowParkour ?? true,
      timeoutMs: 11000,
      ...(preferDryLand ? { requireDryLand: true } : {}),
    };
    let mv = await api.actions.moveNear(baseMoveArgs);
    if (api.aborted) break;
    let vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    let hopMoved = vNow?.position ? Math.hypot(vNow.position.x - curPos.x, vNow.position.z - curPos.z) : 0;

    if (
      preferDryLand &&
      !isOk(mv) &&
      (mv?.reason === 'target_not_dry_land' || mv?.reason === 'require_dry_land_not_met') &&
      (!vNow?.position || hopMoved < minProgress)
    ) {
      let nearCreeper = null;
      if (typeof api.sense?.nearbyHostiles === 'function') {
        const hRes = await api.sense.nearbyHostiles({ maxDistance: 10, includeCreepers: true });
        if (api.aborted) break;
        const list = Array.isArray(hRes?.hostiles) ? hRes.hostiles : [];
        nearCreeper =
          list.find((h) => h && (h.isCreeper || String(h.name ?? '').toLowerCase() === 'creeper')) ??
          null;
      }

      // Stage A: shorten along requested heading to reach dry shoreline
      if (step > 4) {
        for (const frac of [0.6, 0.35]) {
          const subStep = Math.round(step * frac);
          if (subStep < 3 || subStep >= step) continue;
          let subCand = {
            x: Number((curPos.x + vec[0] * subStep).toFixed(2)),
            y: curPos.y,
            z: Number((curPos.z + vec[1] * subStep).toFixed(2)),
          };
          if (typeof api.sense.findSafeSpot === 'function') {
            const sp = await api.sense.findSafeSpot({
              around: subCand,
              minRadius: 0,
              maxRadius: Math.min(3, Math.floor(subStep / 2)),
              maxYDelta: 8,
              avoidSelfRadius: 1.5,
              requireAirFeet: true,
              requireLineOfSight: false,
            });
            if (api.aborted) break;
            if (
              sp?.found &&
              sp.position &&
              Math.abs(sp.position.y - curPos.y) <= 8 &&
              isForwardEnough(sp.position, Math.max(1.5, subStep * 0.35))
            ) {
              subCand = sp.position;
            }
          }
          mv = await api.actions.moveNear({
            ...baseMoveArgs,
            position: subCand,
            distance: Math.min(moveDist, 1.8),
            requireDryLand: true,
          });
          if (api.aborted) break;
          vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
          hopMoved = vNow?.position
            ? Math.hypot(vNow.position.x - curPos.x, vNow.position.z - curPos.z)
            : 0;
          if (isOk(mv) || hopMoved >= minProgress) break;
        }
        if (api.aborted) break;
      }

      // Stage B: try +/-45 degree lateral dry sidesteps when water blocks the straight line
      if (!isOk(mv) && (!vNow?.position || hopMoved < minProgress)) {
        const latStep = Math.min(step, 10);
        const curCreeperDist2d = nearCreeper?.position
          ? Math.hypot(curPos.x - nearCreeper.position.x, curPos.z - nearCreeper.position.z)
          : null;
        const lateralDirs = [Math.PI / 4, -Math.PI / 4].map((ang) => {
          const cos = Math.cos(ang);
          const sin = Math.sin(ang);
          const rx = vec[0] * cos - vec[1] * sin;
          const rz = vec[0] * sin + vec[1] * cos;
          const pt = {
            x: Number((curPos.x + rx * latStep).toFixed(2)),
            y: curPos.y,
            z: Number((curPos.z + rz * latStep).toFixed(2)),
          };
          const distFromCreeper = nearCreeper?.position
            ? Math.hypot(pt.x - nearCreeper.position.x, pt.z - nearCreeper.position.z)
            : 0;
          return { pt, distFromCreeper };
        });
        if (nearCreeper?.position) {
          lateralDirs.sort((a, b) => b.distFromCreeper - a.distFromCreeper);
        }
        for (const lat of lateralDirs) {
          if (curCreeperDist2d !== null && lat.distFromCreeper <= curCreeperDist2d) {
            continue;
          }
          let latCand = lat.pt;
          if (typeof api.sense.findSafeSpot === 'function') {
            const sp = await api.sense.findSafeSpot({
              around: latCand,
              minRadius: 0,
              maxRadius: 3,
              maxYDelta: 8,
              avoidSelfRadius: 1.5,
              requireAirFeet: true,
              requireLineOfSight: false,
            });
            if (api.aborted) break;
            if (
              sp?.found &&
              sp.position &&
              Math.abs(sp.position.y - curPos.y) <= 8 &&
              isForwardEnough(sp.position, 0.5)
            ) {
              latCand = sp.position;
            }
          }
          mv = await api.actions.moveNear({
            ...baseMoveArgs,
            position: latCand,
            distance: Math.min(moveDist, 2.0),
            requireDryLand: true,
          });
          if (api.aborted) break;
          vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
          hopMoved = vNow?.position
            ? Math.hypot(vNow.position.x - curPos.x, vNow.position.z - curPos.z)
            : 0;
          if (isOk(mv) || hopMoved >= minProgress) break;
        }
        if (api.aborted) break;
      }

      // Stage C: jump into water when creeper threatens or preferDryLand wasn't strict
      if (
        !isOk(mv) &&
        (!vNow?.position || hopMoved < minProgress) &&
        (nearCreeper !== null || !explicitPreferDryLand)
      ) {
        const { requireDryLand: _dropDry, ...waterArgs } = baseMoveArgs;
        mv = await api.actions.moveNear(waterArgs);
        if (api.aborted) break;
        vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
        hopMoved = vNow?.position
          ? Math.hypot(vNow.position.x - curPos.x, vNow.position.z - curPos.z)
          : 0;
      }
    }

    const retryableBlock =
      !isOk(mv) &&
      (mv?.reason === 'no_path' || mv?.reason === 'path_timeout' || mv?.reason === 'timeout' || mv?.outcome === 'timeout');
    if (retryableBlock && (!vNow?.position || hopMoved < minProgress)) {
      const floatingWater = vNow?.inWater === true && vNow?.onGround !== true;
      const useAssistedPlace = explicitAllowPlace === true;
      const assistedArgs = {
        ...baseMoveArgs,
        verticalTolerance: 4,
        ...(useAssistedPlace
          ? { allowPlace: true, maxScaffoldBlocks: explicitAllowPlace === true ? 6 : 3 }
          : {}),
      };
      if (!floatingWater || explicitAllowPlace === true) {
        mv = await api.actions.moveNear(assistedArgs);
        if (api.aborted) break;
        vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
        hopMoved = vNow?.position ? Math.hypot(vNow.position.x - curPos.x, vNow.position.z - curPos.z) : 0;
      }

      const floatingWaterAfterAssist = vNow?.inWater === true && vNow?.onGround !== true;
      if (
        !isOk(mv) &&
        mv?.reason === 'no_path' &&
        explicitAllowDig === true &&
        (!vNow?.position || hopMoved < minProgress)
      ) {
        const digRetryArgs = {
          ...assistedArgs,
          allowDig: true,
        };
        if (floatingWaterAfterAssist && explicitAllowPlace !== true) {
          delete digRetryArgs.allowPlace;
        }
        mv = await api.actions.moveNear(digRetryArgs);
        if (api.aborted) break;
        vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
        hopMoved = vNow?.position ? Math.hypot(vNow.position.x - curPos.x, vNow.position.z - curPos.z) : 0;
      }

      const curHp =
        typeof vNow?.health === 'number' && Number.isFinite(vNow.health) ? vNow.health : knownHp;
      if (
        !isOk(mv) &&
        mv?.reason === 'no_path' &&
        (!vNow?.position || hopMoved < minProgress) &&
        !floatingWater &&
        explicitMaxDropDown === null &&
        curHp !== null &&
        curHp >= 14
      ) {
        mv = await api.actions.moveNear({
          ...assistedArgs,
          ...(explicitAllowDig === true ? { allowDig: true } : {}),
          maxDropDown: curHp >= 16 ? 7 : 5,
        });
        if (api.aborted) break;
        vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
        hopMoved = vNow?.position ? Math.hypot(vNow.position.x - curPos.x, vNow.position.z - curPos.z) : 0;
      }

      if (!isOk(mv) && mv?.reason === 'no_path' && (!vNow?.position || hopMoved < minProgress) && typeof api.actions.escapePit === 'function') {
        const escRes = await api.actions.escapePit({
          targetPosition: cand,
          maxPillars: 6,
          allowHarvest: true,
        });
        if (api.aborted) break;
        if (isOk(escRes)) {
          mv = await api.actions.moveNear(assistedArgs);
          if (api.aborted) break;
          vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
          hopMoved = vNow?.position ? Math.hypot(vNow.position.x - curPos.x, vNow.position.z - curPos.z) : 0;
        }
      }
    }

    if (vNow?.position) {
      curPos = vNow.position;
      movedSteps = Math.hypot(curPos.x - startPos.x, curPos.z - startPos.z);
      if (!isOk(mv) && hopMoved < minProgress) {
        lastReason = mv?.reason || 'move_failed';
        break;
      }
    } else if (!isOk(mv)) {
      lastReason = mv?.reason || 'move_failed';
      break;
    } else {
      movedSteps += step;
    }
  }

  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', movedBlocks: Number(movedSteps.toFixed(1)), position: fl(curPos) };
  const ok = movedSteps >= Math.min(4, totalSteps * 0.4);
  return {
    ok,
    outcome: ok ? 'success' : 'failure',
    status: ok ? 'moved' : 'move_failed',
    direction: rawDir || 'forward',
    movedBlocks: Number(movedSteps.toFixed(1)),
    position: fl(curPos),
    ...(ok ? {} : { reason: lastReason || 'move_failed' }),
  };
}
