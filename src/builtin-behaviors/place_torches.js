/**
 * 内置一次性 Task 脚本：安全插火把照明（place_torches）。
 *   - 仅使用背包中现有 `torch` 或 `soul_torch`，在安全半径内搜寻昏暗点并避开自身碰撞箱贴放；
 *   - 由主线程 `actions.place` 自动校验支撑面（排除树叶/玻璃/箱/门/耕地）、半径围栏并登记 `selfPlacedBlocks`。
 */

export const meta = {
  name: 'place_torches',
  description: '使用背包现有火把在自身或指定位置周围昏暗地面/墙面插火把照明（自动跳过亮处并登记自放方块）。',
  params: {
    count: {
      type: 'number',
      default: 4,
      description: '期望插放火把数量（1–16，默认 4）',
    },
    radius: {
      type: 'number',
      default: 12,
      description: '寻找照明落点的水平半径（格，3–24，默认 12）',
    },
    spacing: {
      type: 'number',
      default: 6,
      description: '相邻火把最小水平间距（格，3–12，默认 6）',
    },
    lightThreshold: {
      type: 'number',
      default: 7,
      description: '亮度 <= lightThreshold 时判定为需要补火把（0–14，默认 7）',
    },
    torchType: {
      type: 'string',
      default: 'torch',
      description: '优先使用的火把物品名（torch 或 soul_torch）',
    },
    position: {
      type: 'object',
      description: '可选：照明中心坐标 { x, y, z }；留空则以当前站位为中心',
    },
    positions: {
      type: 'array',
      description: '可选：显式指定要插火把的坐标列表 [{ x, y, z }, ...]，最多 16 个',
    },
  },
};

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function parsePos(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function horizDist(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function countTorchInItems(items, torchName) {
  if (!Array.isArray(items)) return 0;
  let total = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].name === torchName) total += Number(items[i].count || 0);
  }
  return total;
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const targetCount = clamp(Math.floor(Number(p.count ?? 4) || 4), 1, 16);
  const radius = clamp(Number(p.radius ?? 12) || 12, 3, 24);
  const spacing = clamp(Number(p.spacing ?? 6) || 6, 3, 12);
  const rawThresh =
    p.lightThreshold !== undefined && p.lightThreshold !== null ? Number(p.lightThreshold) : 7;
  const lightThreshold = Number.isFinite(rawThresh) ? clamp(Math.floor(rawThresh), 0, 15) : 7;
  const ignoreLight = p.ignoreLight === true;
  const checkSkyLight = p.checkSkyLight === true;
  const requestedTorch =
    typeof p.torchType === 'string' && p.torchType.trim() !== ''
      ? p.torchType.trim()
      : 'torch';
  const explicitCenter = parsePos(p.position);

  const inv = await api.sense.inventory();
  if (!inv || !inv.readable) {
    return { ok: false, status: 'inventory_unreadable', reason: 'inventory_unreadable', placedCount: 0 };
  }

  let torchName = requestedTorch;
  let availableCount = countTorchInItems(inv.items, torchName);
  if (availableCount === 0 && requestedTorch === 'torch') {
    const soulCount = countTorchInItems(inv.items, 'soul_torch');
    if (soulCount > 0) {
      torchName = 'soul_torch';
      availableCount = soulCount;
    }
  }
  if (availableCount <= 0) {
    return {
      ok: false,
      status: 'missing_torch',
      reason: 'missing_torch',
      detail: '背包里没有火把（torch / soul_torch），无法插火把照明。',
      placedCount: 0,
    };
  }

  function parseExplicitPositions(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (Array.isArray(item) && item.length >= 3) {
        const x = Number(item[0]); const y = Number(item[1]); const z = Number(item[2]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) out.push({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });
      } else {
        const posObj = parsePos(item);
        if (posObj) out.push({ x: Math.floor(posObj.x), y: Math.floor(posObj.y), z: Math.floor(posObj.z) });
      }
    }
    return out.slice(0, 16);
  }
  const explicitPositions = parseExplicitPositions(p.positions);
  if (explicitPositions.length > 0) {
    const maxExplicit = Math.min(explicitPositions.length, availableCount);
    const placedExplicit = [];
    let skippedLit = 0;
    let errReason = null;
    for (let i = 0; i < maxExplicit && !api.aborted; i += 1) {
      const cell = explicitPositions[i];
      if (!ignoreLight && p.respectLight === true) {
        const light = await api.sense.lightAt({ position: cell });
        if (api.aborted) break;
        const measured =
          light && light.known === true
            ? (checkSkyLight ? light.combined : (typeof light.blockLight === 'number' ? light.blockLight : light.combined))
            : null;
        if (typeof measured === 'number' && measured > lightThreshold) {
          skippedLit += 1;
          continue;
        }
      }
      const vLive = await api.sense.vitals();
      if (api.aborted) break;
      const curPos = vLive && vLive.position ? vLive.position : null;
      if (curPos && horizDist(curPos, { x: cell.x + 0.5, z: cell.z + 0.5 }) > 4.0) {
        const mv = await api.actions.moveNear({ position: { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, distance: 2.5, timeoutMs: 6500 });
        if (api.aborted) break;
        if (!mv || !mv.ok) {
          errReason = (mv && mv.reason) || 'move_failed';
          continue;
        }
      }
      const eqRes = await api.actions.equip({ itemName: torchName, destination: 'hand' });
      if (api.aborted) break;
      if (!eqRes || !eqRes.ok) {
        errReason = (eqRes && eqRes.reason) || 'equip_failed';
        break;
      }
      const placeRes = await api.actions.place({ position: cell, itemName: torchName });
      if (api.aborted) break;
      if (placeRes && placeRes.ok) {
        placedExplicit.push(cell);
      } else if (placeRes && placeRes.reason) {
        errReason = placeRes.reason;
      }
    }
    if (placedExplicit.length > 0) {
      return { ok: true, status: 'torches_placed', placedCount: placedExplicit.length, requestedCount: explicitPositions.length, torchName, positions: placedExplicit };
    }
    if (skippedLit > 0) {
      return { ok: true, status: 'well_lit', placedCount: 0, litSkipped: skippedLit, torchName, message: '指定点光照已充足，无需额外插火把。' };
    }
    return { ok: false, status: 'place_torches_failed', reason: errReason || 'no_valid_torch_spot', placedCount: 0, torchName };
  }

  const vitals = await api.sense.vitals();
  if (api.aborted) return { ok: false, status: 'aborted', reason: 'aborted', placedCount: 0 };
  const center = explicitCenter || (vitals && vitals.position ? vitals.position : null);
  if (center === null) {
    return { ok: false, status: 'position_unknown', reason: 'position_unknown', placedCount: 0 };
  }

  const maxToPlace = Math.min(targetCount, availableCount);
  const placedPositions = [];
  let litSkipped = 0;
  let lastReason = null;
  const maxAttempts = maxToPlace * 4 + 4;

  for (let attempt = 0; attempt < maxAttempts && placedPositions.length < maxToPlace; attempt += 1) {
    if (api.aborted) break;

    const candidateSpot =
      attempt === 0 && explicitCenter === null
        ? {
            found: true,
            position: {
              x: Math.floor(center.x) + 0.5,
              y: Math.floor(center.y),
              z: Math.floor(center.z) + 0.5,
            },
          }
        : await api.sense.findSafeSpot({
            around: center,
            minRadius: attempt === 0 ? 1.5 : Math.min(spacing, Math.max(2, radius * 0.35)),
            maxRadius: Math.min(16, radius),
            avoidSelfRadius: 0.5,
            requireAirFeet: true,
            seed: attempt + 1,
          });
    if (api.aborted) break;

    if (!candidateSpot || !candidateSpot.found || !candidateSpot.position) {
      if (!lastReason) lastReason = 'no_safe_spot';
      continue;
    }

    const spotPos = candidateSpot.position;
    if (placedPositions.some((prev) => horizDist(prev, spotPos) < spacing - 0.5)) {
      continue;
    }

    if (!ignoreLight) {
      const light = await api.sense.lightAt({ position: spotPos });
      if (api.aborted) break;
      const measured =
        light && light.known === true
          ? (checkSkyLight ? light.combined : (typeof light.blockLight === 'number' ? light.blockLight : light.combined))
          : null;
      if (typeof measured === 'number' && measured > lightThreshold) {
        litSkipped += 1;
        continue;
      }
    }

    const liveVitals = await api.sense.vitals();
    if (api.aborted) break;
    const curPos = liveVitals && liveVitals.position ? liveVitals.position : center;
    if (horizDist(curPos, spotPos) > 3.5) {
      const mv = await api.actions.moveNear({
        position: spotPos,
        distance: 2.2,
        timeoutMs: 6500,
      });
      if (api.aborted) break;
      if (!mv || !mv.ok) {
        lastReason = mv && mv.reason ? mv.reason : 'move_failed';
        continue;
      }
    }

    const eqRes = await api.actions.equip({ itemName: torchName, destination: 'hand' });
    if (api.aborted) break;
    if (!eqRes || !eqRes.ok) {
      lastReason = eqRes && eqRes.reason ? eqRes.reason : 'equip_failed';
      break;
    }

    const postMoveVitals = await api.sense.vitals();
    if (api.aborted) break;
    const standNow = postMoveVitals && postMoveVitals.position ? postMoveVitals.position : curPos;
    const baseCell = { x: Math.floor(spotPos.x), y: Math.floor(spotPos.y), z: Math.floor(spotPos.z) };
    const candidateCells = [
      baseCell,
      { x: baseCell.x + 1, y: baseCell.y, z: baseCell.z },
      { x: baseCell.x - 1, y: baseCell.y, z: baseCell.z },
      { x: baseCell.x, y: baseCell.y, z: baseCell.z + 1 },
      { x: baseCell.x, y: baseCell.y, z: baseCell.z - 1 },
    ];

    let placedThisSpot = false;
    for (let c = 0; c < candidateCells.length; c += 1) {
      if (api.aborted) break;
      const cell = candidateCells[c];
      const cellDist = horizDist(standNow, { x: cell.x + 0.5, z: cell.z + 0.5 });
      if (cellDist < 0.9 || cellDist > 4.3) continue;
      if (placedPositions.some((prev) => horizDist(prev, { x: cell.x + 0.5, z: cell.z + 0.5 }) < spacing - 0.5)) {
        continue;
      }

      const placeRes = await api.actions.place({ position: cell, itemName: torchName });
      if (api.aborted) break;
      if (placeRes && placeRes.ok) {
        placedPositions.push({ x: cell.x, y: cell.y, z: cell.z });
        placedThisSpot = true;
        break;
      }
      if (placeRes && placeRes.reason) {
        lastReason = placeRes.reason;
      }
    }
  }

  if (placedPositions.length > 0) {
    return {
      ok: true,
      status: 'torches_placed',
      placedCount: placedPositions.length,
      requestedCount: targetCount,
      torchName,
      positions: placedPositions,
    };
  }

  if (litSkipped > 0) {
    return {
      ok: true,
      status: 'well_lit',
      placedCount: 0,
      litSkipped,
      torchName,
      message: '周边光照充足，无需额外插火把。',
    };
  }

  return {
    ok: false,
    status: 'place_torches_failed',
    reason: lastReason || 'no_valid_torch_spot',
    placedCount: 0,
    torchName,
  };
}
