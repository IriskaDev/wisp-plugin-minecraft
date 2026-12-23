/**
 * 内置持续 Mode 脚本：周边侦察勘探（scout）。
 *   - 在自主活动半径内沿多个方位扇区安全巡查地形、光照、遮蔽点、成熟作物、设施与敌对分布；
 *   - 每轮汇总侦察要点记录日志并靠近回返基准点；若传 `maxCycles > 0` 则完成指定轮数后返回结构化侦察简报。
 */

export const meta = {
  name: 'scout',
  description: '在安全半径内多方位侦察周边地形、遮蔽庇护、光源、作物、设施与敌对威胁；支持连续巡查或有限轮次回报。',
  params: {
    around: {
      type: 'object',
      description: '可选：侦察中心坐标 { x, y, z }；留空则以主玩家或当前位置为中心',
    },
    radius: {
      type: 'number',
      default: 14,
      description: '单轮侦察扇区外探半径（格，5–28）',
    },
    waypointsPerCycle: {
      type: 'number',
      default: 4,
      description: '每轮踩点方位数（2–8）',
    },
    maxCycles: {
      type: 'number',
      default: 0,
      description: '侦察轮数；0 表示持续巡查模式，>0 表示完成指定轮数后返回简报',
    },
    pollIntervalMs: {
      type: 'number',
      default: 600,
      description: '扇区之间停顿采样间隔（毫秒）',
    },
    direction: {
      type: 'string',
      description:
        '可选：定向远征方向（north/south/east/west/northeast/northwest/southeast/southwest 或 北/南/东/西/东北/东南/西北/西南）；传入后沿该方向单调推进不再绕圈',
    },
    seek: {
      type: 'string',
      description:
        "可选：搜索目标类型（'land'/'dry_land'/'trees'/'bamboo'/'竹子'/'sugar_cane'/'甘蔗'/'stone'/'structure'/'village'，或任意方块英文名如 'pumpkin'），命中即停下回报 targetFound",
    },
    stepBlocks: {
      type: 'number',
      default: 28,
      description: '定向远征单步推进距离（格，16–40，默认 28）',
    },
  },
};

const DIRECTION_TABLE = {
  north: { dx: 0, dz: -1, labelCn: '北' },
  n: { dx: 0, dz: -1, labelCn: '北' },
  北: { dx: 0, dz: -1, labelCn: '北' },
  south: { dx: 0, dz: 1, labelCn: '南' },
  s: { dx: 0, dz: 1, labelCn: '南' },
  南: { dx: 0, dz: 1, labelCn: '南' },
  east: { dx: 1, dz: 0, labelCn: '东' },
  e: { dx: 1, dz: 0, labelCn: '东' },
  东: { dx: 1, dz: 0, labelCn: '东' },
  west: { dx: -1, dz: 0, labelCn: '西' },
  w: { dx: -1, dz: 0, labelCn: '西' },
  西: { dx: -1, dz: 0, labelCn: '西' },
  northeast: { dx: Math.SQRT1_2, dz: -Math.SQRT1_2, labelCn: '东北' },
  ne: { dx: Math.SQRT1_2, dz: -Math.SQRT1_2, labelCn: '东北' },
  东北: { dx: Math.SQRT1_2, dz: -Math.SQRT1_2, labelCn: '东北' },
  southeast: { dx: Math.SQRT1_2, dz: Math.SQRT1_2, labelCn: '东南' },
  se: { dx: Math.SQRT1_2, dz: Math.SQRT1_2, labelCn: '东南' },
  东南: { dx: Math.SQRT1_2, dz: Math.SQRT1_2, labelCn: '东南' },
  northwest: { dx: -Math.SQRT1_2, dz: -Math.SQRT1_2, labelCn: '西北' },
  nw: { dx: -Math.SQRT1_2, dz: -Math.SQRT1_2, labelCn: '西北' },
  西北: { dx: -Math.SQRT1_2, dz: -Math.SQRT1_2, labelCn: '西北' },
  southwest: { dx: -Math.SQRT1_2, dz: Math.SQRT1_2, labelCn: '西南' },
  sw: { dx: -Math.SQRT1_2, dz: Math.SQRT1_2, labelCn: '西南' },
  西南: { dx: -Math.SQRT1_2, dz: Math.SQRT1_2, labelCn: '西南' },
};

function resolveDirectionVector(rawDir) {
  if (typeof rawDir !== 'string') return null;
  const key = rawDir.trim().toLowerCase();
  if (!key) return null;
  return DIRECTION_TABLE[key] ?? null;
}

function normalizeSeekTarget(rawSeek) {
  if (typeof rawSeek !== 'string') return null;
  const k = rawSeek.trim().toLowerCase();
  if (k === 'land' || k === 'dry_land') return 'dry_land';
  if (k === 'trees' || k === 'stone') return k;
  if (k === 'bamboo' || k === '竹' || k === '竹子' || k === '竹林') return 'bamboo';
  if (k === 'sugar_cane' || k === 'sugarcane' || k === '甘蔗') return 'sugar_cane';
  if (k === 'structure' || k === 'building' || k === 'house' || k === '建筑' || k === '房屋') {
    return 'structure';
  }
  if (k === 'village' || k === 'settlement' || k === 'villager' || k === '村' || k === '村子' || k === '村庄') {
    return 'village';
  }
  return null;
}

function resolveBlockSeekSpec(rawSeek, seekTarget) {
  if (seekTarget === 'bamboo') {
    return { kind: 'bamboo', blockNames: ['bamboo', 'bamboo_sapling'], labelCn: '竹子' };
  }
  if (seekTarget === 'sugar_cane') {
    return { kind: 'sugar_cane', blockNames: ['sugar_cane'], labelCn: '甘蔗' };
  }
  if (seekTarget === null && typeof rawSeek === 'string') {
    let cleaned = rawSeek.trim().toLowerCase();
    if (cleaned.startsWith('minecraft:')) cleaned = cleaned.slice('minecraft:'.length);
    if (/^[a-z][a-z0-9_]{1,40}(?:\s*,\s*(?:minecraft:)?[a-z][a-z0-9_]{1,40})*$/.test(cleaned)) {
      const blockNames = cleaned
        .split(',')
        .map((s) => s.trim().replace(/^minecraft:/, ''))
        .filter(Boolean);
      if (blockNames.length > 0) {
        return { kind: blockNames[0], blockNames, labelCn: blockNames[0] };
      }
    }
  }
  return null;
}

function isVillageFarEntityLabel(label) {
  if (typeof label !== 'string') return false;
  const s = label.trim();
  return s === '村民' || s.startsWith('村民·') || s === '流浪商人' || s === '铁傀儡';
}

function normalizeScoutEntityKey(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().toLowerCase();
  if (s.startsWith('minecraft:')) s = s.slice('minecraft:'.length);
  return s.replace(/[\s-]+/g, '_');
}

function estimatePositionFromBearing(selfPos, directionCn, distance) {
  if (
    !selfPos ||
    typeof selfPos.x !== 'number' ||
    typeof selfPos.y !== 'number' ||
    typeof selfPos.z !== 'number' ||
    !Number.isFinite(selfPos.x) ||
    !Number.isFinite(selfPos.y) ||
    !Number.isFinite(selfPos.z) ||
    typeof directionCn !== 'string' ||
    typeof distance !== 'number' ||
    !Number.isFinite(distance) ||
    distance < 0
  ) {
    return null;
  }
  const vec = resolveDirectionVector(directionCn);
  if (vec === null) return null;
  return {
    x: Math.round(selfPos.x + vec.dx * distance),
    y: Math.round(selfPos.y),
    z: Math.round(selfPos.z + vec.dz * distance),
  };
}

function matchSeekLandmark(probe, seekTarget) {
  if (!seekTarget || !probe) return null;
  const landmarks = Array.isArray(probe.landmarks) ? probe.landmarks : [];
  const buildings = Array.isArray(probe.buildings) ? probe.buildings : [];
  if (seekTarget === 'structure') {
    for (const b of buildings) {
      if (b && b.anchorPos && b.isSelfBuilt !== true) {
        return {
          kind: 'structure',
          source: 'visible_building',
          label: b.styleLabelCn || '可见房屋',
          directionCn: b.directionCn || '',
          bearingCn: b.bearingCn || b.directionCn || '',
          distance: typeof b.distance === 'number' && Number.isFinite(b.distance) && b.distance >= 0 ? b.distance : 0,
          position: b.anchorPos,
          ...(b.visibleDoorPos ? { visibleDoorPos: b.visibleDoorPos } : {}),
          ...(b.footprint ? { footprint: b.footprint } : {}),
        };
      }
    }
    for (const lm of landmarks) {
      if (lm && lm.position && lm.kind === 'structure' && lm.isSelfBuilt !== true) {
        return lm;
      }
    }
    return null;
  }
  if (seekTarget === 'village') {
    const entities = Array.isArray(probe.entities) ? probe.entities : [];
    for (const e of entities) {
      if (
        !e ||
        !e.position ||
        typeof e.position.x !== 'number' ||
        typeof e.position.y !== 'number' ||
        typeof e.position.z !== 'number' ||
        !Number.isFinite(e.position.x) ||
        !Number.isFinite(e.position.y) ||
        !Number.isFinite(e.position.z)
      ) {
        continue;
      }
      const nm = normalizeScoutEntityKey(e.name);
      const disp = normalizeScoutEntityKey(e.displayName);
      if (nm === 'villager' || nm === 'iron_golem' || disp === 'villager' || disp === 'iron_golem' || disp === '村民' || disp === '铁傀儡') {
        const dist =
          typeof e.distance === 'number' && Number.isFinite(e.distance) && e.distance >= 0
            ? Math.round(e.distance)
            : 0;
        return {
          kind: 'village',
          source: 'entity',
          label: e.displayName || nm || disp,
          directionCn: e.directionCn || '',
          distance: dist,
          position: {
            x: Math.round(e.position.x),
            y: Math.round(e.position.y),
            z: Math.round(e.position.z),
          },
        };
      }
    }
    const extBuildings = buildings.filter((b) => b && b.anchorPos && b.isSelfBuilt !== true);
    if (extBuildings.length >= 2) {
      let bestAnchor = extBuildings[0];
      let bestClusterCount = 0;
      for (const cand of extBuildings) {
        const cnt = extBuildings.filter(
          (b) =>
            Math.hypot(
              b.anchorPos.x - cand.anchorPos.x,
              b.anchorPos.z - cand.anchorPos.z,
            ) <= 60,
        ).length;
        const candDist = typeof cand.distance === 'number' && Number.isFinite(cand.distance) && cand.distance >= 0 ? cand.distance : Infinity;
        const bestDist = typeof bestAnchor.distance === 'number' && Number.isFinite(bestAnchor.distance) && bestAnchor.distance >= 0 ? bestAnchor.distance : Infinity;
        if (cnt > bestClusterCount || (cnt === bestClusterCount && candDist < bestDist)) {
          bestClusterCount = cnt;
          bestAnchor = cand;
        }
      }
      if (bestClusterCount >= 2) {
        return {
          kind: 'village',
          source: 'visible_village_houses',
          label: '可见房屋群/疑似村落',
          buildingCount: bestClusterCount,
          directionCn: bestAnchor.directionCn || '',
          bearingCn: bestAnchor.bearingCn || bestAnchor.directionCn || '',
          distance: typeof bestAnchor.distance === 'number' && Number.isFinite(bestAnchor.distance) && bestAnchor.distance >= 0 ? bestAnchor.distance : 0,
          position: bestAnchor.anchorPos,
          ...(bestAnchor.visibleDoorPos ? { visibleDoorPos: bestAnchor.visibleDoorPos } : {}),
        };
      }
    }
    for (const lm of landmarks) {
      if (
        lm &&
        lm.position &&
        lm.kind === 'structure' &&
        lm.isSelfBuilt !== true &&
        Number(lm.structureClusterCount ?? 1) >= 2
      ) {
        return {
          ...lm,
          kind: 'village',
          source: 'structure_cluster',
        };
      }
    }
    const farEntities = Array.isArray(probe.farEntities) ? probe.farEntities : [];
    for (const g of farEntities) {
      if (!g || !isVillageFarEntityLabel(g.label)) continue;
      const rawDist = g.approxDistance;
      const dist =
        typeof rawDist === 'number' && Number.isFinite(rawDist) && rawDist >= 0
          ? Math.round(rawDist)
          : null;
      const estPos =
        dist !== null ? estimatePositionFromBearing(probe.selfPos, g.directionCn, dist) : null;
      return {
        kind: 'village',
        source: 'far_entity',
        label: g.label,
        directionCn: g.directionCn || '',
        distance: dist ?? 48,
        approximate: true,
        ...(estPos ? { position: estPos } : {}),
      };
    }
    return null;
  }
  for (const lm of landmarks) {
    if (!lm || !lm.position) continue;
    if (seekTarget === 'dry_land') {
      if (lm.kind === 'dry_land' || lm.kind === 'trees' || lm.kind === 'stone' || lm.kind === 'shore') {
        return lm;
      }
    } else if (lm.kind === seekTarget) {
      return lm;
    }
  }
  return null;
}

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

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const explicitAround = parsePos(p.around);
  const radius = clamp(Number(p.radius ?? 14) || 14, 5, 28);
  const waypoints = clamp(Math.floor(Number(p.waypointsPerCycle ?? 4) || 4), 2, 8);
  const maxCycles = Math.max(0, Math.floor(Number(p.maxCycles ?? 0) || 0));
  const pollMs = clamp(Number(p.pollIntervalMs ?? 600) || 600, 150, 3000);
  const parsedDirection = resolveDirectionVector(p.direction);
  const seekTarget = normalizeSeekTarget(p.seek);
  const rawSeek = typeof p.seek === 'string' ? p.seek.trim() : '';
  const blockSeekSpec = resolveBlockSeekSpec(rawSeek, seekTarget);
  const unknownSeek = rawSeek !== '' && seekTarget === null && blockSeekSpec === null ? rawSeek : null;
  const directionalMode = parsedDirection !== null || seekTarget !== null || blockSeekSpec !== null;
  const dirVec = parsedDirection ?? DIRECTION_TABLE.north;
  const stepBlocks = clamp(Math.round(Number(p.stepBlocks ?? 28) || 28), 16, 40);

  let cycles = 0;
  let waypointsVisited = 0;
  let darkSpotsSeen = 0;
  let shelteredSpotsSeen = 0;
  let hostileMaxSeen = 0;
  let matureCropsSeen = 0;
  const seenUtilities = new Set();
  const hostileNames = new Set();
  const biomesSeen = new Set();
  const landmarksFound = [];
  const landmarkKeys = new Set();
  let lastTerrainSummary = null;

  async function sampleMacroTerrain(macroRadiusOverride, knownSelfPos = null) {
    let latestLandmarks = [];
    let latestEntities = [];
    let latestFarEntities = [];
    let latestBuildings = [];
    let resolvedSelfPos = knownSelfPos;
    try {
      const requestedRadius =
        typeof macroRadiusOverride === 'number'
          ? clamp(macroRadiusOverride, 32, 96)
          : clamp(Math.max(radius * 3, 48), 32, 96);
      const macroObs = await api.sense.observe({
        scope: 'macro',
        macroRadius: requestedRadius,
      });
      if (macroObs && Array.isArray(macroObs.entities)) {
        latestEntities = macroObs.entities;
      }
      if (macroObs && Array.isArray(macroObs.farEntities)) {
        latestFarEntities = macroObs.farEntities;
      }
      if (macroObs && macroObs.visibleBuildings && Array.isArray(macroObs.visibleBuildings.buildings)) {
        latestBuildings = macroObs.visibleBuildings.buildings;
      }
      const macro = macroObs && macroObs.macroTopography ? macroObs.macroTopography : null;
      if (macro && macro.known) {
        if (Array.isArray(macro.biomesSeen)) {
          for (const b of macro.biomesSeen) {
            if (typeof b === 'string' && b !== '') biomesSeen.add(b);
          }
        }
        if (Array.isArray(macro.landmarks)) {
          latestLandmarks = macro.landmarks;
          for (const lm of macro.landmarks) {
            if (!lm || !lm.position) continue;
            const k = `${lm.kind}:${lm.position.x},${lm.position.y},${lm.position.z}`;
            if (!landmarkKeys.has(k) && landmarksFound.length < 12) {
              landmarkKeys.add(k);
              landmarksFound.push(lm);
            }
          }
        }
        if (Array.isArray(macro.sectors) && macro.sectors.length > 0) {
          lastTerrainSummary = macro.sectors
            .filter((s) => s && s.loadedCount > 0)
            .slice(0, 6)
            .map((s) => `${s.directionCn}:${s.dominantLabelCn}`)
            .join('、');
        }
      }
      if (
        resolvedSelfPos === null &&
        seekTarget === 'village' &&
        latestFarEntities.some((g) => g && isVillageFarEntityLabel(g.label))
      ) {
        try {
          const v = await api.sense.vitals();
          if (v && v.position) resolvedSelfPos = v.position;
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore macro probe errors in minimal test mocks */
    }
    return {
      landmarks: latestLandmarks,
      entities: latestEntities,
      farEntities: latestFarEntities,
      buildings: latestBuildings,
      selfPos: resolvedSelfPos,
    };
  }

  async function probeBlockSeek() {
    if (blockSeekSpec === null || typeof api.sense.findBlock !== 'function') return null;
    try {
      const hit = await api.sense.findBlock({
        blockNames: blockSeekSpec.blockNames,
        maxDistance: 32,
        minDy: -10,
        maxDy: 12,
      });
      if (hit && hit.found && hit.position) {
        return {
          kind: blockSeekSpec.kind,
          label: blockSeekSpec.labelCn,
          name: hit.name || blockSeekSpec.blockNames[0],
          position: hit.position,
          distance: typeof hit.distance === 'number' ? Math.round(hit.distance) : null,
          source: 'find_block',
        };
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  if (directionalMode) {
    while (!api.aborted) {
      if (maxCycles > 0 && cycles >= maxCycles) {
        return {
          ok: true,
          status: 'scout_complete',
          cycles,
          waypointsVisited,
          direction: dirVec.labelCn,
          biomesSeen: Array.from(biomesSeen),
          landmarksFound,
          terrainSummary: lastTerrainSummary,
        };
      }

      cycles += 1;
      const preProbe = await sampleMacroTerrain(96);
      if (api.aborted) break;
      const preMatch = matchSeekLandmark(preProbe, seekTarget) ?? (await probeBlockSeek());
      if (api.aborted) break;
      if (preMatch !== null) {
        return {
          ok: true,
          status: 'scout_target_found',
          targetFound: preMatch,
          cycles,
          waypointsVisited,
          direction: dirVec.labelCn,
          biomesSeen: Array.from(biomesSeen),
          landmarksFound,
          terrainSummary: lastTerrainSummary,
        };
      }

      const vitals = await api.sense.vitals();
      if (api.aborted) break;
      const selfPos = vitals && vitals.position ? vitals.position : null;
      if (selfPos === null) {
        const slept = await api.sleep(pollMs);
        if (!slept || api.aborted) break;
        continue;
      }

      const nextWp = {
        x: Math.round(selfPos.x + dirVec.dx * stepBlocks),
        y: Math.round(selfPos.y),
        z: Math.round(selfPos.z + dirVec.dz * stepBlocks),
      };
      api.log(`scout expedition cycle=${cycles} dir=${dirVec.labelCn} -> (${nextWp.x}, ${nextWp.y}, ${nextWp.z})`);
      const mv = await api.actions.moveNear({
        position: nextWp,
        distance: 4,
        verticalTolerance: 16,
        allowPlace: false,
        timeoutMs: 14000,
      });
      if (api.aborted) break;
      if (mv && mv.ok !== false) waypointsVisited += 1;

      if (seekTarget !== null || blockSeekSpec !== null) {
        const postProbe = await sampleMacroTerrain(96, null);
        if (api.aborted) break;
        const postMatch = matchSeekLandmark(postProbe, seekTarget) ?? (await probeBlockSeek());
        if (api.aborted) break;
        if (postMatch !== null) {
          return {
            ok: true,
            status: 'scout_target_found',
            targetFound: postMatch,
            cycles,
            waypointsVisited,
            direction: dirVec.labelCn,
            biomesSeen: Array.from(biomesSeen),
            landmarksFound,
            terrainSummary: lastTerrainSummary,
          };
        }
      }

      const slept = await api.sleep(pollMs);
      if (!slept || api.aborted) break;
    }

    return {
      ok: true,
      status: 'scout_ended',
      cycles,
      waypointsVisited,
      direction: dirVec.labelCn,
      biomesSeen: Array.from(biomesSeen),
      landmarksFound,
      terrainSummary: lastTerrainSummary,
    };
  }

  while (!api.aborted) {
    if (maxCycles > 0 && cycles >= maxCycles) {
      return {
        ok: true,
        status: 'scout_complete',
        cycles,
        waypointsVisited,
        darkSpotsSeen,
        shelteredSpotsSeen,
        hostileMaxSeen,
        matureCropsSeen,
        hostileTypes: Array.from(hostileNames),
        utilitiesFound: Array.from(seenUtilities),
        biomesSeen: Array.from(biomesSeen),
        landmarksFound,
        terrainSummary: lastTerrainSummary,
      };
    }

    cycles += 1;
    await sampleMacroTerrain();
    if (api.aborted) break;
    const vitals = await api.sense.vitals();
    if (api.aborted) break;
    const selfPos = vitals && vitals.position ? vitals.position : null;

    let center = explicitAround;
    if (center === null) {
      const player = await api.sense.findPlayer({ maxDistance: 28 });
      if (api.aborted) break;
      center = player && player.found && player.position ? player.position : selfPos;
    }
    if (center === null) {
      const slept = await api.sleep(pollMs);
      if (!slept || api.aborted) break;
      continue;
    }

    for (let step = 0; step < waypoints; step += 1) {
      if (api.aborted) break;
      const seed = cycles * 31 + step * 7;
      const minR = clamp(radius * 0.45, 2, 10);
      const maxR = clamp(radius, minR + 1, 28);
      const spot = await api.sense.findSafeSpot({
        around: center,
        minRadius: minR,
        maxRadius: maxR,
        avoidSelfRadius: 2,
        seed,
      });
      if (api.aborted) break;

      if (spot && spot.found && spot.position) {
        const mv = await api.actions.moveNear({
          position: spot.position,
          distance: 1.8,
          allowPlace: false,
          timeoutMs: 7500,
        });
        if (api.aborted) break;
        if (mv && mv.ok) waypointsVisited += 1;
      }

      const hereVitals = await api.sense.vitals();
      if (api.aborted) break;
      if (hereVitals && hereVitals.sheltered === true) shelteredSpotsSeen += 1;

      const light = await api.sense.lightAt();
      if (api.aborted) break;
      if (light && light.known === true && typeof light.combined === 'number' && light.combined <= 7) {
        darkSpotsSeen += 1;
      }

      const hostileRes = await api.sense.nearbyHostiles({ maxDistance: 16, includeCreepers: true });
      if (api.aborted) break;
      const hostiles = hostileRes && Array.isArray(hostileRes.hostiles) ? hostileRes.hostiles : [];
      if (hostiles.length > hostileMaxSeen) hostileMaxSeen = hostiles.length;
      for (let i = 0; i < hostiles.length; i += 1) {
        if (hostiles[i].name) hostileNames.add(hostiles[i].name);
      }

      const cropRes = await api.sense.scanCrops({ maxDistance: 10, includeImmature: false });
      if (api.aborted) break;
      if (cropRes && Array.isArray(cropRes.crops) && cropRes.crops.length > matureCropsSeen) {
        matureCropsSeen = cropRes.crops.length;
      }

      if (typeof api.sense.findUtilityBlock === 'function') {
        for (const kind of ['crafting_table', 'furnace', 'chest', 'bed', 'door']) {
          const util = await api.sense.findUtilityBlock({ kind, maxDistance: 14 });
          if (api.aborted) break;
          if (util && util.found) seenUtilities.add(kind);
        }
        if (api.aborted) break;
      }

      api.log(
        `scout cycle=${cycles} wp=${step + 1}/${waypoints}: hostiles=${hostiles.length}, sheltered=${shelteredSpotsSeen}, dark=${darkSpotsSeen}`,
      );

      const slept = await api.sleep(pollMs);
      if (!slept || api.aborted) break;
    }

    if (!api.aborted && maxCycles === 0) {
      await api.actions.moveNear({
        position: center,
        distance: 3,
        allowPlace: false,
        timeoutMs: 6500,
      });
    }
  }

  return {
    ok: true,
    status: 'scout_ended',
    cycles,
    waypointsVisited,
    darkSpotsSeen,
    shelteredSpotsSeen,
    hostileMaxSeen,
    matureCropsSeen,
    hostileTypes: Array.from(hostileNames),
    utilitiesFound: Array.from(seenUtilities),
    biomesSeen: Array.from(biomesSeen),
    landmarksFound,
    terrainSummary: lastTerrainSummary,
    ...(unknownSeek !== null ? { warning: `unknown_seek_target:${unknownSeek}` } : {}),
  };
}
