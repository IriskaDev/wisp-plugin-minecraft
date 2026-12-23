export const meta = {
  name: 'smelt_item',
  description: '使用附近或指定熔炉/高炉/烟熏炉查看、装料点火或回收成品（默认装好原料与燃料后立即返回，让熔炉后台自动烧炼，过会儿用 mode:"take_output" 一次取回；仅在显式传 maxWaitMs > 0 时才原地等待）。',
  params: {
    mode: {
      type: 'string',
      default: 'smelt',
      description: '操作模式：smelt（装料烧炼并收取成品）/ inspect（查看槽位与进度）/ take_output（仅收集现有成品）/ take_fuel（仅取回燃料槽剩余燃料，不影响原料与成品）/ take_all（清空并取回炉内成品、原料与燃料）',
    },
    inputItem: {
      type: 'string',
      description: '待烧炼原料 ID（如 raw_iron / cobblestone / beef），也支持直接填期望成品（如 iron_ingot）',
    },
    itemName: {
      type: 'string',
      description: 'inputItem 别名（如 raw_iron / iron_ingot）',
    },
    count: {
      type: 'number',
      default: 1,
      description: '期望烧炼件数（1–64，默认 1）',
    },
    fuelItem: {
      type: 'string',
      description: '可选：指定安全燃料（coal / charcoal / oak_planks 等）；缺省自动选择安全燃料',
    },
    fuelCount: {
      type: 'number',
      description: '可选：指定放入燃料数量（正整数）',
    },
    position: {
      type: 'object',
      description: '可选：指定熔炉坐标 { x, y, z }；留空则自动寻找附近可用熔炉',
    },
    searchRadius: {
      type: 'number',
      default: 16,
      description: '自动搜索熔炉半径（格，4–32）',
    },
    maxWaitMs: {
      type: 'number',
      default: 0,
      description: '装料后最长等待烧炼成品时间（毫秒，0–120000；默认 0 表示装好点火即返回，不用干等；需要原地等烤完时再显式传入正数）',
    },
    pollSliceMs: {
      type: 'number',
      default: 2500,
      description: '显式等待成品时的轮询检查间隔（毫秒，150–5000，默认 2500）',
    },
  },
};

const OUTPUT_TO_INPUTS = {
  iron_ingot: ['raw_iron', 'iron_ore', 'deepslate_iron_ore'],
  copper_ingot: ['raw_copper', 'copper_ore', 'deepslate_copper_ore'],
  gold_ingot: ['raw_gold', 'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  netherite_scrap: ['ancient_debris'],
  stone: ['cobblestone'],
  smooth_stone: ['stone'],
  glass: ['sand', 'red_sand'],
  brick: ['clay_ball'],
  terracotta: ['clay'],
  nether_brick: ['netherrack'],
  baked_potato: ['potato'],
  cooked_beef: ['beef'],
  cooked_porkchop: ['porkchop'],
  cooked_chicken: ['chicken'],
  cooked_mutton: ['mutton'],
  cooked_rabbit: ['rabbit'],
  cooked_cod: ['cod'],
  cooked_salmon: ['salmon'],
  dried_kelp: ['kelp'],
  charcoal: ['oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log', 'pale_oak_log'],
};

const INPUT_TO_OUTPUT = {
  raw_iron: 'iron_ingot',
  iron_ore: 'iron_ingot',
  deepslate_iron_ore: 'iron_ingot',
  raw_copper: 'copper_ingot',
  copper_ore: 'copper_ingot',
  deepslate_copper_ore: 'copper_ingot',
  raw_gold: 'gold_ingot',
  gold_ore: 'gold_ingot',
  deepslate_gold_ore: 'gold_ingot',
  nether_gold_ore: 'gold_ingot',
  ancient_debris: 'netherite_scrap',
  cobblestone: 'stone',
  stone: 'smooth_stone',
  sand: 'glass',
  red_sand: 'glass',
  clay_ball: 'brick',
  clay: 'terracotta',
  netherrack: 'nether_brick',
  potato: 'baked_potato',
  beef: 'cooked_beef',
  porkchop: 'cooked_porkchop',
  chicken: 'cooked_chicken',
  mutton: 'cooked_mutton',
  rabbit: 'cooked_rabbit',
  cod: 'cooked_cod',
  salmon: 'cooked_salmon',
  kelp: 'dried_kelp',
  oak_log: 'charcoal',
  spruce_log: 'charcoal',
  birch_log: 'charcoal',
  jungle_log: 'charcoal',
  acacia_log: 'charcoal',
  dark_oak_log: 'charcoal',
  mangrove_log: 'charcoal',
  cherry_log: 'charcoal',
  pale_oak_log: 'charcoal',
};

function normName(raw) {
  if (typeof raw !== 'string') return '';
  const t = raw.trim().toLowerCase();
  return t.startsWith('minecraft:') ? t.slice('minecraft:'.length) : t;
}

function isActionOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

function normalizePos(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function distToBlockCenter(pos, blockPos) {
  const dx = blockPos.x + 0.5 - pos.x;
  const dy = blockPos.y + 0.5 - (pos.y + 1.0);
  const dz = blockPos.z + 0.5 - pos.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

async function moveNearIfNeeded(api, pos, distance, timeoutMs) {
  const vitals = await api.sense.vitals();
  if (vitals?.position && distToBlockCenter(vitals.position, pos) <= 4.0) {
    return { ok: true, outcome: 'success' };
  }
  let res;
  try {
    res = await api.actions.moveNear({
      position: pos,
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

function resolveInputNameFromBag(inv, requestedRaw) {
  const counts = new Map();
  if (inv && inv.readable && Array.isArray(inv.items)) {
    for (const it of inv.items) {
      if (!it || !it.name || !(it.count > 0)) continue;
      const n = normName(it.name);
      counts.set(n, (counts.get(n) ?? 0) + it.count);
    }
  }
  if ((counts.get(requestedRaw) ?? 0) > 0) {
    return requestedRaw;
  }
  const candidates = OUTPUT_TO_INPUTS[requestedRaw];
  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
      if ((counts.get(candidate) ?? 0) > 0) {
        return candidate;
      }
    }
    return candidates[0];
  }
  return requestedRaw;
}

export async function run(api, params) {
  if (typeof api.actions.useFurnace !== 'function') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'use_furnace_unavailable',
    };
  }

  const rawMode = String(params?.mode ?? params?.action ?? 'smelt').trim().toLowerCase();
  if (rawMode !== 'smelt' && rawMode !== 'inspect' && rawMode !== 'take_output' && rawMode !== 'take_fuel' && rawMode !== 'take_all') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_mode',
      detail: `不支持的模式: ${rawMode}`,
    };
  }

  const rawCount = params?.count;
  let desiredCount = 1;
  if (rawCount !== undefined && rawCount !== null) {
    const parsedCount =
      typeof rawCount === 'number'
        ? rawCount
        : typeof rawCount === 'string' && rawCount.trim() !== ''
          ? Number(rawCount)
          : NaN;
    if (!Number.isFinite(parsedCount) || !Number.isInteger(parsedCount) || parsedCount <= 0 || parsedCount > 64) {
      return { ok: false, outcome: 'failure', reason: 'invalid_count' };
    }
    desiredCount = parsedCount;
  }

  const rawFuelCount = params?.fuelCount;
  let fuelCount;
  if (rawFuelCount !== undefined && rawFuelCount !== null) {
    const parsedFuelCount =
      typeof rawFuelCount === 'number'
        ? rawFuelCount
        : typeof rawFuelCount === 'string' && rawFuelCount.trim() !== ''
          ? Number(rawFuelCount)
          : NaN;
    if (!Number.isFinite(parsedFuelCount) || !Number.isInteger(parsedFuelCount) || parsedFuelCount <= 0 || parsedFuelCount > 64) {
      return { ok: false, outcome: 'failure', reason: 'invalid_count' };
    }
    fuelCount = parsedFuelCount;
  }

  const fuelItem = typeof params?.fuelItem === 'string' && params.fuelItem.trim()
    ? normName(params.fuelItem)
    : undefined;

  let resolvedInputName = null;
  if (rawMode === 'smelt') {
    const rawRequested = normName(params?.inputItem ?? params?.itemName ?? '');
    if (!rawRequested) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'missing_input',
        detail: 'smelt 模式须指定 inputItem 或 itemName',
      };
    }
    const inv = typeof api.sense.inventory === 'function' ? await api.sense.inventory() : null;
    resolvedInputName = resolveInputNameFromBag(inv, rawRequested);
  }

  const pinnedPos = normalizePos(params?.position);
  if (params?.position !== undefined && params?.position !== null && pinnedPos === null) {
    return { ok: false, outcome: 'failure', reason: 'invalid_position' };
  }

  const searchRadius = Math.max(4, Math.min(32, Number(params?.searchRadius) || 16));
  const excludePositions = [];
  const maxCandidates = pinnedPos ? 1 : 4;
  let lastFailure = null;

  for (let attempt = 0; attempt < maxCandidates; attempt += 1) {
    if (api.aborted) {
      return { ok: false, outcome: 'interrupted', reason: 'aborted' };
    }

    let targetPos = pinnedPos;
    if (!targetPos) {
      if (typeof api.sense.findUtilityBlock !== 'function') {
        return { ok: false, outcome: 'failure', reason: 'find_utility_unavailable' };
      }
      const found = await api.sense.findUtilityBlock({
        kind: 'furnace',
        maxDistance: searchRadius,
        excludePositions,
      });
      if (!found || !found.found || !found.position) {
        if (lastFailure !== null) return lastFailure;
        return { ok: false, outcome: 'failure', reason: 'no_furnace_found' };
      }
      targetPos = normalizePos(found.position);
      if (!targetPos) {
        return { ok: false, outcome: 'failure', reason: 'no_furnace_found' };
      }
    }

    const moveRes = await moveNearIfNeeded(api, targetPos, 2.8, 12_000);
    if (api.aborted || moveRes.outcome === 'interrupted') {
      return {
        ok: false,
        outcome: 'interrupted',
        reason: moveRes.reason ?? 'aborted',
        position: targetPos,
      };
    }

    const vitalsAfterMove = await api.sense.vitals();
    const withinReach =
      vitalsAfterMove?.position &&
      distToBlockCenter(vitalsAfterMove.position, targetPos) <= 4.5;
    if (!isActionOk(moveRes) && !withinReach) {
      const failObj = {
        ok: false,
        outcome: moveRes.outcome ?? 'failure',
        reason: moveRes.reason ?? 'cannot_reach_furnace',
        position: targetPos,
      };
      if (pinnedPos || moveRes.reason === 'out_of_autonomy_radius') {
        return failObj;
      }
      lastFailure = failObj;
      excludePositions.push({ x: targetPos.x, y: targetPos.y, z: targetPos.z });
      continue;
    }

    if (rawMode === 'inspect') {
      const res = await api.actions.useFurnace({ position: targetPos, action: 'inspect' });
      if (!isActionOk(res)) {
        return {
          ok: false,
          outcome: res?.outcome ?? 'failure',
          reason: res?.reason ?? 'furnace_inspect_failed',
          ...(typeof res?.detail === 'string' && res.detail.trim() !== '' ? { detail: res.detail.trim() } : {}),
          position: targetPos,
          ...(res?.containerType ? { containerType: res.containerType } : {}),
        };
      }
      const out = res.output ?? res;
      return {
        ok: true,
        outcome: 'success',
        status: 'inspected',
        mode: 'inspect',
        position: out.position ?? targetPos,
        containerType: out.containerType ?? 'furnace',
        furnace: out.furnace ?? null,
      };
    }

    if (rawMode === 'take_output') {
      const res = await api.actions.useFurnace({ position: targetPos, action: 'take_output' });
      if (!isActionOk(res)) {
        return {
          ok: false,
          outcome: res?.outcome ?? 'failure',
          reason: res?.reason ?? 'furnace_take_failed',
          ...(typeof res?.detail === 'string' && res.detail.trim() !== '' ? { detail: res.detail.trim() } : {}),
          mode: 'take_output',
          position: targetPos,
          ...(res?.containerType ? { containerType: res.containerType } : {}),
        };
      }
      const out = res.output ?? res;
      return {
        ok: true,
        outcome: 'success',
        status: (out.tookCount ?? 0) > 0 ? 'collected' : 'empty_output',
        mode: 'take_output',
        position: out.position ?? targetPos,
        containerType: out.containerType ?? 'furnace',
        outputItem: out.takenOutput?.itemName ?? null,
        smeltedCount: out.tookCount ?? 0,
        furnace: out.furnace ?? null,
      };
    }

    if (rawMode === 'take_fuel') {
      const res = await api.actions.useFurnace({ position: targetPos, action: 'take_fuel' });
      if (api.aborted || res?.outcome === 'interrupted') {
        const abortFurnace = res?.furnace ?? res?.output?.furnace ?? null;
        return {
          ok: false,
          outcome: 'interrupted',
          reason: res?.reason ?? 'aborted',
          mode: 'take_fuel',
          position: targetPos,
          ...(abortFurnace !== null ? { furnace: abortFurnace } : {}),
        };
      }
      if (!isActionOk(res)) {
        const failFurnace = res?.furnace ?? res?.output?.furnace ?? null;
        return {
          ok: false,
          outcome: res?.outcome ?? 'failure',
          reason: res?.reason ?? 'furnace_take_failed',
          ...(typeof res?.detail === 'string' && res.detail.trim() !== '' ? { detail: res.detail.trim() } : {}),
          mode: 'take_fuel',
          position: targetPos,
          ...(res?.containerType ? { containerType: res.containerType } : {}),
          ...(failFurnace !== null ? { furnace: failFurnace } : {}),
        };
      }
      const out = res.output ?? res;
      const takenFuel = out.takenFuel ?? null;
      const tookCount = out.tookCount ?? takenFuel?.count ?? 0;
      return {
        ok: true,
        outcome: 'success',
        status: tookCount > 0 ? 'taken_fuel' : 'empty_fuel',
        mode: 'take_fuel',
        position: out.position ?? targetPos,
        containerType: out.containerType ?? 'furnace',
        ...(takenFuel ? { takenFuel, fuelItem: takenFuel.itemName } : {}),
        tookCount,
        furnace: out.furnace ?? null,
      };
    }

    if (rawMode === 'take_all') {
      const res = await api.actions.useFurnace({ position: targetPos, action: 'take_all' });
      if (api.aborted || res?.outcome === 'interrupted') {
        const abortFurnace = res?.furnace ?? res?.output?.furnace ?? null;
        return {
          ok: false,
          outcome: 'interrupted',
          reason: res?.reason ?? 'aborted',
          mode: 'take_all',
          position: targetPos,
          ...(abortFurnace !== null ? { furnace: abortFurnace } : {}),
        };
      }
      if (!isActionOk(res)) {
        const failFurnace = res?.furnace ?? res?.output?.furnace ?? null;
        return {
          ok: false,
          outcome: res?.outcome ?? 'failure',
          reason: res?.reason ?? 'furnace_take_failed',
          ...(typeof res?.detail === 'string' && res.detail.trim() !== '' ? { detail: res.detail.trim() } : {}),
          mode: 'take_all',
          position: targetPos,
          ...(res?.containerType ? { containerType: res.containerType } : {}),
          ...(failFurnace !== null ? { furnace: failFurnace } : {}),
        };
      }
      const out = res.output ?? res;
      const takenOutput = out.takenOutput ?? null;
      const takenInput = out.takenInput ?? null;
      const takenFuel = out.takenFuel ?? null;
      const tookAny = Boolean(takenOutput || takenInput || takenFuel);
      return {
        ok: true,
        outcome: 'success',
        status: tookAny ? 'taken_all' : 'empty',
        mode: 'take_all',
        position: out.position ?? targetPos,
        containerType: out.containerType ?? 'furnace',
        ...(takenOutput ? { takenOutput } : {}),
        ...(takenInput ? { takenInput } : {}),
        ...(takenFuel ? { takenFuel } : {}),
        ...(out.partial ? { partial: true, ...(out.reason ? { reason: out.reason } : {}) } : {}),
        furnace: out.furnace ?? null,
      };
    }

    // rawMode === 'smelt'
    const loadRes = await api.actions.useFurnace({
      position: targetPos,
      action: 'load',
      inputItem: resolvedInputName,
      inputCount: desiredCount,
      ...(fuelItem !== undefined ? { fuelItem } : {}),
      ...(fuelCount !== undefined ? { fuelCount } : {}),
      collectExistingOutputFirst: true,
    });

    if (api.aborted || loadRes?.outcome === 'interrupted') {
      return {
        ok: false,
        outcome: 'interrupted',
        reason: loadRes?.reason ?? 'aborted',
        position: targetPos,
        inputItem: resolvedInputName,
      };
    }

    if (!isActionOk(loadRes)) {
      const reason = loadRes?.reason ?? 'furnace_load_failed';
      const loadFurnace = loadRes?.furnace ?? loadRes?.output?.furnace ?? null;
      const failObj = {
        ok: false,
        outcome: loadRes?.outcome ?? 'failure',
        reason,
        ...(typeof loadRes?.detail === 'string' && loadRes.detail.trim() !== ''
          ? { detail: loadRes.detail.trim() }
          : {}),
        position: targetPos,
        containerType: loadRes?.containerType ?? 'furnace',
        inputItem: resolvedInputName,
        ...(fuelItem !== undefined ? { fuelItem } : {}),
        ...(loadFurnace !== null ? { furnace: loadFurnace } : {}),
      };
      const switchFurnace =
        !pinnedPos &&
        (reason === 'incompatible_furnace_type' || reason === 'furnace_busy_different_input');
      if (switchFurnace) {
        lastFailure = failObj;
        excludePositions.push({ x: targetPos.x, y: targetPos.y, z: targetPos.z });
        continue;
      }
      return failObj;
    }

    const loadOut = loadRes.output ?? loadRes;
    const furnaceType = loadOut.containerType ?? 'furnace';
    const loadedInputCount = loadOut.loadedInput?.count ?? 0;
    const loadedFuelItem = loadOut.loadedFuel?.itemName ?? fuelItem ?? null;
    const loadedFuelCount = loadOut.loadedFuel?.count ?? 0;
    const previousOutput =
      loadOut.takenOutput && (loadOut.takenOutput.count ?? 0) > 0
        ? loadOut.takenOutput
        : null;
    let outputItemName = INPUT_TO_OUTPUT[resolvedInputName] ?? null;
    let smeltedCount = 0;
    let lastFurnaceSnap = loadOut.furnace ?? null;

    const maxWaitRaw = params?.maxWaitMs;
    const maxWaitMs =
      typeof maxWaitRaw === 'number' && Number.isFinite(maxWaitRaw)
        ? Math.max(0, Math.min(120_000, Math.floor(maxWaitRaw)))
        : 0;
    const pollSliceRaw = params?.pollSliceMs;
    const pollSliceMs =
      typeof pollSliceRaw === 'number' && Number.isFinite(pollSliceRaw)
        ? Math.max(150, Math.min(5000, Math.floor(pollSliceRaw)))
        : 2500;

    const deadline = Date.now() + maxWaitMs;
    while (smeltedCount < desiredCount && Date.now() < deadline && !api.aborted) {
      const waitMs = Math.min(pollSliceMs, Math.max(50, deadline - Date.now()));
      const slept = await api.sleep(waitMs);
      if (!slept || api.aborted) {
        return {
          ok: false,
          outcome: 'interrupted',
          reason: 'aborted',
          position: targetPos,
          containerType: furnaceType,
          inputItem: resolvedInputName,
          outputItem: outputItemName,
          smeltedCount,
          loadedInputCount,
          ...(previousOutput !== null ? { previousOutput } : {}),
        };
      }

      const pollRes = await api.actions.useFurnace({
        position: targetPos,
        action: 'inspect',
      });
      if (api.aborted || pollRes?.outcome === 'interrupted') {
        return {
          ok: false,
          outcome: 'interrupted',
          reason: pollRes?.reason ?? 'aborted',
          position: targetPos,
          containerType: furnaceType,
          inputItem: resolvedInputName,
          outputItem: outputItemName,
          smeltedCount,
          loadedInputCount,
          ...(previousOutput !== null ? { previousOutput } : {}),
        };
      }
      if (!isActionOk(pollRes)) {
        return {
          ok: false,
          outcome: pollRes?.outcome ?? 'failure',
          reason: pollRes?.reason ?? 'furnace_poll_failed',
          position: targetPos,
          containerType: furnaceType,
          inputItem: resolvedInputName,
          outputItem: outputItemName,
          smeltedCount,
          loadedInputCount,
          ...(previousOutput !== null ? { previousOutput } : {}),
        };
      }
      const pollOut = pollRes.output ?? pollRes;
      const f = pollOut.furnace ?? null;
      if (f) {
        lastFurnaceSnap = f;
      }

      const readyOutCount = f?.output?.count ?? 0;
      const noInputLeft = !f?.input;
      const fuelExhausted = Boolean(f?.input && !f?.burning && !f?.fuel);
      const reachedDeadline = Date.now() >= deadline;
      const targetReady = readyOutCount >= desiredCount - smeltedCount || readyOutCount >= 64;
      const shouldTakeNow =
        readyOutCount > 0 && (targetReady || noInputLeft || fuelExhausted || reachedDeadline);

      if (shouldTakeNow) {
        const takeRes = await api.actions.useFurnace({
          position: targetPos,
          action: 'take_output',
        });
        if (api.aborted || takeRes?.outcome === 'interrupted') {
          return {
            ok: false,
            outcome: 'interrupted',
            reason: takeRes?.reason ?? 'aborted',
            position: targetPos,
            containerType: furnaceType,
            inputItem: resolvedInputName,
            outputItem: outputItemName,
            smeltedCount,
            loadedInputCount,
            ...(previousOutput !== null ? { previousOutput } : {}),
          };
        }
        if (!isActionOk(takeRes)) {
          return {
            ok: false,
            outcome: takeRes?.outcome ?? 'failure',
            reason: takeRes?.reason ?? 'furnace_take_failed',
            position: targetPos,
            containerType: furnaceType,
            inputItem: resolvedInputName,
            outputItem: outputItemName,
            smeltedCount,
            loadedInputCount,
            ...(previousOutput !== null ? { previousOutput } : {}),
          };
        }
        const takeOut = takeRes.output ?? takeRes;
        if (takeOut.takenOutput && (takeOut.takenOutput.count ?? 0) > 0) {
          smeltedCount += takeOut.takenOutput.count;
          outputItemName = takeOut.takenOutput.itemName ?? outputItemName;
        }
        if (takeOut.furnace) {
          lastFurnaceSnap = takeOut.furnace;
        }
        if (smeltedCount >= desiredCount || noInputLeft || fuelExhausted || reachedDeadline) {
          break;
        }
      } else if ((!f?.input && !f?.output) || fuelExhausted) {
        break;
      }
    }

    if (api.aborted) {
      return {
        ok: false,
        outcome: 'interrupted',
        reason: 'aborted',
        position: targetPos,
        containerType: furnaceType,
        inputItem: resolvedInputName,
        outputItem: outputItemName,
        smeltedCount,
        loadedInputCount,
        ...(previousOutput !== null ? { previousOutput } : {}),
      };
    }

    const stillSmelting = Boolean(
      lastFurnaceSnap?.input && (lastFurnaceSnap.burning || lastFurnaceSnap.fuel),
    );
    const remainingInputCount = lastFurnaceSnap?.input?.count ?? 0;

    return {
      ok: true,
      outcome: 'success',
      status: smeltedCount > 0 ? 'smelted' : 'smelting',
      position: loadOut.position ?? targetPos,
      containerType: furnaceType,
      inputItem: resolvedInputName,
      outputItem: outputItemName,
      smeltedCount,
      loadedInputCount,
      stillSmelting,
      remainingInputCount,
      ...(previousOutput !== null ? { previousOutput } : {}),
      ...(loadedFuelItem !== null ? { fuelItem: loadedFuelItem } : {}),
      ...(loadedFuelCount > 0 ? { loadedFuelCount } : {}),
      furnace: lastFurnaceSnap,
    };
  }

  return lastFailure ?? { ok: false, outcome: 'failure', reason: 'no_furnace_found' };
}
