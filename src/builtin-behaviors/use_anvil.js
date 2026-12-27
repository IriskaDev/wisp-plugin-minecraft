export const meta = {
  name: 'use_anvil',
  description: '走到附近或指定铁砧处给命名牌/装备改名刻字（mode:"rename"，默认只改 1 张命名牌不浪费），或修复/合并附魔装备（mode:"combine"）。',
  params: {
    mode: {
      type: 'string',
      default: 'rename',
      description: '操作模式：rename（改名/给命名牌刻字，默认）/ combine（合并修理或打附魔书；兼容 repair/enchant/merge 别名）',
    },
    itemName: {
      type: 'string',
      required: true,
      description: '左格物品 ID 或中文名（如 name_tag / 命名牌 / iron_pickaxe / 铁镐）',
    },
    newName: {
      type: 'string',
      default: '',
      description: '目标自定义名称（rename 模式必填，最多 50 字符；combine 模式可选顺带改名）',
    },
    secondItem: {
      type: 'string',
      default: '',
      description: '右格材料或副物品 ID/中文名（combine 模式必填，如 iron_ingot / 铁锭 / enchanted_book）',
    },
    count: {
      type: 'number',
      default: 1,
      description: 'rename 模式下一次改名的堆叠数量（默认 1，避免一次改掉整组命名牌）',
    },
    position: {
      type: 'object',
      description: '可选：指定铁砧坐标 { x, y, z }；留空自动查找附近铁砧',
    },
    searchRadius: {
      type: 'number',
      default: 24,
      description: '未指定坐标时搜寻铁砧的最大距离（格，4–48，默认 24）',
    },
  },
};

const ANVIL_BLOCK_NAMES = ['anvil', 'chipped_anvil', 'damaged_anvil'];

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

function dist3(a, b) {
  const dx = (b.x + 0.5) - a.x;
  const dy = (b.y + 0.5) - (a.y + 1.0);
  const dz = (b.z + 0.5) - a.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

async function moveNearSingle(api, pos, distance, timeoutMs, finalPosition) {
  let res;
  try {
    res = await api.actions.moveNear({
      position: pos,
      ...(finalPosition ? { finalPosition } : {}),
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

async function moveNearIfNeeded(api, pos, distance, timeoutMs) {
  const vitals = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (vitals?.position) {
    const d = dist3(vitals.position, pos);
    if (d <= 4.0) {
      return { ok: true, outcome: 'success' };
    }
    if (d > 24) {
      const ratio = 24 / d;
      const mid = {
        x: Number((vitals.position.x + (pos.x + 0.5 - vitals.position.x) * ratio).toFixed(2)),
        y: Number((vitals.position.y + (pos.y + 0.5 - vitals.position.y) * ratio).toFixed(2)),
        z: Number((vitals.position.z + (pos.z + 0.5 - vitals.position.z) * ratio).toFixed(2)),
      };
      const hopRes = await moveNearSingle(api, mid, 3.5, 12000, pos);
      if (api.aborted || hopRes?.outcome === 'interrupted') {
        return { ok: false, outcome: 'interrupted', reason: hopRes?.reason ?? 'aborted' };
      }
      const afterHop = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      if (afterHop?.position && dist3(afterHop.position, pos) <= 4.0) {
        return { ok: true, outcome: 'success' };
      }
    }
  }
  return await moveNearSingle(api, pos, distance, timeoutMs);
}

export async function run(api, params) {
  if (typeof api.actions.useAnvil !== 'function') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'use_anvil_unavailable',
    };
  }

  const p = params && typeof params === 'object' ? params : {};
  const rawMode = String(p.mode ?? p.action ?? 'rename').trim().toLowerCase();
  const mode =
    rawMode === 'rename' || rawMode === 'name'
      ? 'rename'
      : rawMode === 'combine' || rawMode === 'repair' || rawMode === 'enchant' || rawMode === 'merge'
        ? 'combine'
        : null;
  if (mode === null) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_anvil_mode',
      detail: `不支持的铁砧模式: ${rawMode}`,
    };
  }

  const itemName = [p.itemName, p.item, p.leftItem, p.name, p.targetItem]
    .find((v) => typeof v === 'string' && v.trim() !== '')
    ?.trim() ?? '';
  if (!itemName) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'missing_item_name',
      detail: '必须指定要放入铁砧左格的 itemName',
    };
  }

  const newName = [p.newName, p.customName, p.renameTo, p.text]
    .find((v) => typeof v === 'string' && v.trim() !== '')
    ?.trim() ?? '';
  if (mode === 'rename' && !newName) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'missing_new_name',
      detail: '改名模式必须指定 newName',
    };
  }

  const secondItem = [p.secondItem, p.material, p.rightItem]
    .find((v) => typeof v === 'string' && v.trim() !== '')
    ?.trim() ?? '';
  if (mode === 'combine' && !secondItem) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'missing_second_item',
      detail: '合并/修复模式必须指定 secondItem',
    };
  }

  const rawCount = p.count;
  const count =
    rawCount !== undefined && Number.isFinite(Number(rawCount)) && Number(rawCount) > 0
      ? Math.max(1, Math.min(64, Math.floor(Number(rawCount))))
      : 1;

  const rawRadius = Number(p.searchRadius ?? p.radius ?? 24);
  const searchRadius = Number.isFinite(rawRadius) && rawRadius > 0
    ? Math.max(4, Math.min(48, Math.floor(rawRadius)))
    : 24;

  let anvilPos = normalizePos(p.position ?? (p.x !== undefined ? p : null));
  if (!anvilPos) {
    if (typeof api.sense.findUtilityBlock === 'function') {
      const found = await api.sense.findUtilityBlock({
        kind: 'anvil',
        maxDistance: searchRadius,
      }).catch(() => null);
      if (found?.found && found.position) {
        anvilPos = normalizePos(found.position);
      }
    }
    if (!anvilPos && typeof api.sense.findBlock === 'function') {
      const foundBlk = await api.sense.findBlock({
        blockNames: ANVIL_BLOCK_NAMES,
        maxDistance: Math.min(32, searchRadius),
      }).catch(() => null);
      if (foundBlk?.found && foundBlk.position) {
        anvilPos = normalizePos(foundBlk.position);
      }
    }
  }

  if (!anvilPos) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'no_anvil_found',
      detail: `附近 ${searchRadius} 格内未找到铁砧（需先合成或放置铁砧）`,
    };
  }

  const moveRes = await moveNearIfNeeded(api, anvilPos, 2.8, 12000);
  if (api.aborted || moveRes?.outcome === 'interrupted') {
    return {
      ok: false,
      outcome: 'interrupted',
      reason: moveRes?.reason ?? 'aborted',
      position: anvilPos,
    };
  }

  const vAfter = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  const withinReach = vAfter?.position && dist3(vAfter.position, anvilPos) <= 4.5;
  if (!isActionOk(moveRes) && !withinReach) {
    return {
      ok: false,
      outcome: moveRes?.outcome ?? 'failure',
      reason: moveRes?.reason ?? 'cannot_reach_anvil',
      position: anvilPos,
    };
  }

  const anvilRes = await api.actions.useAnvil({
    position: anvilPos,
    mode,
    itemName,
    ...(newName ? { newName } : {}),
    ...(secondItem ? { secondItem } : {}),
    count,
  });

  if (api.aborted || anvilRes?.outcome === 'interrupted') {
    return {
      ok: false,
      outcome: 'interrupted',
      reason: anvilRes?.reason ?? 'aborted',
      position: anvilPos,
    };
  }

  if (isActionOk(anvilRes)) {
    const out = anvilRes.output && typeof anvilRes.output === 'object' ? anvilRes.output : anvilRes;
    return {
      ok: true,
      outcome: 'success',
      status: mode === 'rename' ? 'renamed' : 'combined',
      mode,
      position: out.position ?? anvilPos,
      itemName: out.itemName ?? itemName,
      ...(out.secondItem ? { secondItem: out.secondItem } : {}),
      resultItem: out.resultItem ?? out.itemName ?? itemName,
      count: Number(out.count) || count,
      ...(out.customName ? { customName: out.customName } : {}),
      ...(typeof out.xpCost === 'number' ? { xpCost: out.xpCost } : {}),
      ...(out.autoUnequippedSlot ? { autoUnequippedSlot: out.autoUnequippedSlot } : {}),
      ...(out.reEquippedSlot ? { reEquippedSlot: out.reEquippedSlot } : {}),
    };
  }

  const out = anvilRes?.output && typeof anvilRes.output === 'object' ? anvilRes.output : anvilRes;
  return {
    ok: false,
    outcome: anvilRes?.outcome ?? 'failure',
    reason: anvilRes?.reason ?? 'anvil_failed',
    ...(anvilRes?.detail ? { detail: anvilRes.detail } : out?.detail ? { detail: out.detail } : {}),
    ...(typeof out?.requiredLevel === 'number' ? { requiredLevel: out.requiredLevel } : {}),
    ...(typeof out?.currentLevel === 'number' ? { currentLevel: out.currentLevel } : {}),
    position: anvilPos,
  };
}
