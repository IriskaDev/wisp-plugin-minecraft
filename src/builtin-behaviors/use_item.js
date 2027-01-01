export const meta = {
  name: 'use_item',
  description: '在空气中右键使用、饮用、投掷或长按手持物品（打开空地图获得已探索地图、喝药水/牛奶/蜂蜜瓶、扔雪球/鸡蛋/末影珍珠/风弹/喷溅药水、放烟花、吹山羊角、用望远镜），以及 mode: "glide" 展开鞘翅滑翔并用烟花推进。',
  params: {
    itemName: {
      type: 'string',
      default: '',
      description: '物品 ID 或中文别名（如 map/空地图、milk_bucket/牛奶、potion/药水、honey_bottle/蜂蜜瓶、ender_pearl/末影珍珠、snowball/雪球、egg/鸡蛋、wind_charge/风弹、firework_rocket/烟花、goat_horn/山羊角、spyglass/望远镜、elytra/鞘翅）',
    },
    mode: {
      type: 'string',
      default: 'use',
      description: '操作模式：use（默认使用/自动判定饮用或长按）/ drink（饮用）/ throw（投掷）/ glide（鞘翅滑翔）',
    },
    offHand: {
      type: 'boolean',
      default: false,
      description: '是否使用副手物品（默认 false）',
    },
    holdMs: {
      type: 'number',
      default: 0,
      description: '可选：长按持续时间（毫秒，0 表示按物品自动决定）',
    },
    lookAt: {
      type: 'object',
      description: '可选：使用前朝向的目标坐标 { x, y, z }',
    },
    direction: {
      type: 'string',
      default: '',
      description: '可选：滑翔或投掷朝向（north/south/east/west 或 北/南/东/西）',
    },
    useFirework: {
      type: 'boolean',
      default: true,
      description: '滑翔模式（glide）下是否使用烟花火箭推进（默认 true）',
    },
    fireworkCount: {
      type: 'number',
      default: 1,
      description: '滑翔模式（glide）下最多发射烟花数（0–3，默认 1）',
    },
    durationMs: {
      type: 'number',
      default: 5000,
      description: '滑翔模式（glide）持续时间（毫秒，500–20000，默认 5000）',
    },
    count: {
      type: 'number',
      default: 1,
      description: '连续使用次数（1–16，默认 1；滑翔模式忽略）',
    },
  },
};

const ITEM_ALIASES = {
  空地图: 'map',
  空白地图: 'map',
  地图: 'map',
  牛奶: 'milk_bucket',
  奶桶: 'milk_bucket',
  蜂蜜瓶: 'honey_bottle',
  药水: 'potion',
  喷溅药水: 'splash_potion',
  滞留药水: 'lingering_potion',
  末影珍珠: 'ender_pearl',
  末影之眼: 'ender_eye',
  雪球: 'snowball',
  鸡蛋: 'egg',
  附魔之瓶: 'experience_bottle',
  经验瓶: 'experience_bottle',
  风弹: 'wind_charge',
  烟花: 'firework_rocket',
  烟花火箭: 'firework_rocket',
  山羊角: 'goat_horn',
  望远镜: 'spyglass',
  鞘翅: 'elytra',
};

const DIR_MAP = {
  north: { dx: 0, dz: -1 }, n: { dx: 0, dz: -1 }, 北: { dx: 0, dz: -1 },
  south: { dx: 0, dz: 1 }, s: { dx: 0, dz: 1 }, 南: { dx: 0, dz: 1 },
  east: { dx: 1, dz: 0 }, e: { dx: 1, dz: 0 }, 东: { dx: 1, dz: 0 },
  west: { dx: -1, dz: 0 }, w: { dx: -1, dz: 0 }, 西: { dx: -1, dz: 0 },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');

function resolveItem(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  if (ITEM_ALIASES[s]) return ITEM_ALIASES[s];
  return s.toLowerCase().replace(/^minecraft:/, '');
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const itemName = resolveItem(p.itemName ?? p.item ?? '');
  const mode = typeof p.mode === 'string' && p.mode.trim() !== '' ? p.mode.trim().toLowerCase() : 'use';
  const dirKey = typeof p.direction === 'string' ? p.direction.trim().toLowerCase() : '';
  const dirVec = DIR_MAP[dirKey] ?? null;

  if (mode === 'glide' || itemName === 'elytra') {
    if (typeof api.actions.elytraGlide !== 'function') {
      return { ok: false, outcome: 'failure', reason: 'elytra_glide_unavailable' };
    }
    const res = await api.actions.elytraGlide({
      ...(dirVec ? { direction: dirVec } : {}),
      ...(p.lookAt && typeof p.lookAt === 'object' ? { targetPosition: p.lookAt } : {}),
      useFirework: p.useFirework !== false,
      fireworkCount: Number.isFinite(Number(p.fireworkCount)) ? Number(p.fireworkCount) : 1,
      durationMs: Number.isFinite(Number(p.durationMs)) ? Number(p.durationMs) : 5000,
    });
    return isOk(res)
      ? { ok: true, outcome: 'success', ...res }
      : { ok: false, outcome: res?.outcome || 'failure', reason: res?.reason || 'elytra_glide_failed', ...(res?.detail ? { detail: res.detail } : {}) };
  }

  if (typeof api.actions.useHeldItem !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'use_held_item_unavailable' };
  }

  const count = Math.max(1, Math.min(16, Math.floor(Number(p.count ?? 1) || 1)));
  const offHand = p.offHand === true;
  const holdMs = Number.isFinite(Number(p.holdMs)) && Number(p.holdMs) > 0 ? Math.floor(Number(p.holdMs)) : 0;
  const results = [];
  let lastFail = null;

  for (let i = 0; i < count; i += 1) {
    if (api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', usedCount: results.length };
    }
    const res = await api.actions.useHeldItem({
      ...(itemName ? { itemName } : {}),
      offHand,
      ...(holdMs > 0 ? { holdMs } : {}),
      ...(p.lookAt && typeof p.lookAt === 'object' ? { lookAt: p.lookAt } : {}),
    });
    if (isOk(res)) {
      results.push(res);
    } else {
      lastFail = res;
      break;
    }
  }

  if (results.length === 0) {
    return {
      ok: false,
      outcome: lastFail?.outcome || 'failure',
      reason: lastFail?.reason || 'use_item_failed',
      ...(lastFail?.detail ? { detail: lastFail.detail } : {}),
    };
  }
  return {
    ok: results.length === count,
    outcome: results.length === count ? 'success' : 'failure',
    status: results.length === count ? 'used_item' : 'partial',
    usedCount: results.length,
    totalRequested: count,
    last: results[results.length - 1],
    ...(results.length < count && lastFail?.reason ? { reason: lastFail.reason } : {}),
  };
}
