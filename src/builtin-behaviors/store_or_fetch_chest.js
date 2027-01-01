export const meta = {
  name: 'store_or_fetch_chest',
  description: '查看、存入、取出或整理附近/指定箱子、木桶、潜影盒与末影箱中的物品（store 自动优先存入已有同类或告示牌匹配的箱子并保留随身必需装备与食物；sort 单箱合并排序；organize 扫描附近多箱多趟跨箱归类、合并零散堆叠并逐箱排整齐，绝不动随身背包原有物品）。',
  params: {
    mode: {
      type: 'string',
      default: 'store',
      description: '操作模式：inspect（查看）/ store（存入，未指定坐标时自动优先存入已有同类或告示牌匹配的箱子）/ fetch（取出）/ sort（单箱合并堆叠并按类别排整齐）/ organize（盘点附近多个箱子，按告示牌、主导类别或同物归集多趟跨箱整理并逐箱排整齐，仅借用空背包中转、绝不存走随身装备与原背包物品）',
    },
    itemName: {
      type: 'string',
      description: '单个物品 ID（如 cobblestone / iron_ingot）；store 模式留空时批量存放多余物资并保留随身必需装备与食物',
    },
    count: {
      type: 'number',
      description: '存取数量（正整数；缺省时转移全部匹配数量）',
    },
    items: {
      type: 'array',
      description: '可选：批量物品列表 [{ itemName, count? }]，优先于 itemName/count',
    },
    position: {
      type: 'object',
      description: '可选：指定箱子/木桶坐标 { x, y, z }；留空则自动查找附近可用容器',
    },
    searchRadius: {
      type: 'number',
      default: 16,
      description: '未指定坐标时查找附近容器的半径（格，4–32，默认 16）',
    },
    keepEssentialGear: {
      type: 'boolean',
      default: true,
      description: '批量 store 时是否保留工具、武器、护甲、盾牌、弓箭、少量火把与随身食物（默认 true）',
    },
    containerKind: {
      type: 'string',
      default: 'any',
      description: '可选：限定容器类型 any | chest | ender_chest | shulker_box（默认 any；organize 模式不触碰个人末影箱）',
    },
  },
};

const SAFE_FOOD_SET = new Set([
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'cooked_rabbit',
  'cooked_cod',
  'cooked_salmon',
  'bread',
  'baked_potato',
  'golden_carrot',
  'golden_apple',
  'enchanted_golden_apple',
  'apple',
  'carrot',
  'melon_slice',
  'sweet_berries',
  'pumpkin_pie',
  'beetroot_soup',
  'mushroom_stew',
  'rabbit_stew',
  'cookie',
  'beef',
  'porkchop',
  'chicken',
  'mutton',
  'rabbit',
  'cod',
  'salmon',
  'potato',
  'dried_kelp',
  'beetroot',
]);

const EXACT_ESSENTIALS = new Set([
  'bow',
  'crossbow',
  'shield',
  'trident',
  'mace',
  'elytra',
  'flint_and_steel',
  'fishing_rod',
  'shears',
  'totem_of_undying',
  'compass',
  'clock',
]);

const TOOL_OR_ARMOR_SUFFIXES = [
  '_pickaxe',
  '_axe',
  '_shovel',
  '_hoe',
  '_sword',
  '_helmet',
  '_chestplate',
  '_leggings',
  '_boots',
];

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

function posKey(p) {
  return `${p.x},${p.y},${p.z}`;
}

function distToBlockCenter(pos, blockPos) {
  const dx = blockPos.x + 0.5 - pos.x;
  const dy = blockPos.y + 0.5 - (pos.y + 1.0);
  const dz = blockPos.z + 0.5 - pos.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function isEssentialKeepItem(itemName) {
  if (EXACT_ESSENTIALS.has(itemName) || SAFE_FOOD_SET.has(itemName)) return true;
  for (const suffix of TOOL_OR_ARMOR_SUFFIXES) {
    if (itemName.endsWith(suffix)) return true;
  }
  return false;
}

function validateCountField(raw) {
  if (raw === undefined || raw === null) return { ok: true, count: undefined };
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0 || n > 2304) {
    return { ok: false };
  }
  return { ok: true, count: n };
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

function buildBulkDepositPlan(inv, keepEssentialGear) {
  const counts = new Map();
  const order = [];
  for (const it of inv.items ?? []) {
    if (!it || !it.name || !(it.count > 0)) continue;
    const name = normName(it.name);
    if (!name) continue;
    if (!counts.has(name)) order.push(name);
    counts.set(name, (counts.get(name) ?? 0) + it.count);
  }

  const hasBow = counts.has('bow') || counts.has('crossbow');
  const specs = [];
  const keptItems = [];

  for (const name of order) {
    const total = counts.get(name) ?? 0;
    if (total <= 0) continue;

    if (keepEssentialGear) {
      if (isEssentialKeepItem(name)) {
        keptItems.push({ itemName: name, count: total });
        continue;
      }
      if ((name === 'torch' || name === 'soul_torch')) {
        const keepTorch = Math.min(total, 16);
        keptItems.push({ itemName: name, count: keepTorch });
        const surplus = total - keepTorch;
        if (surplus > 0) {
          specs.push({ itemName: name, count: surplus });
        }
        continue;
      }
      if (hasBow && (name === 'arrow' || name === 'spectral_arrow' || name === 'tipped_arrow')) {
        keptItems.push({ itemName: name, count: total });
        continue;
      }
    }
    specs.push({ itemName: name, count: total });
  }

  return { specs, keptItems };
}

function isFurnaceName(raw) {
  const n = normName(raw);
  return n === 'furnace' || n === 'blast_furnace' || n === 'smoker';
}

function readBlockNameFromFailure(res) {
  if (!res || typeof res !== 'object') return '';
  const out = res.output && typeof res.output === 'object' ? res.output : res;
  return normName(out.blockName ?? res.blockName ?? out.containerType ?? res.containerType ?? '');
}

const CAT_LABELS_CN = {
  gear: '工具装备',
  food: '食物农产',
  ores: '矿石杂材',
  wood: '木料家具',
  stone: '石材建筑',
  misc: '杂物装饰',
};

const CAT_FOOD_EXACT = new Set([
  'bread', 'apple', 'golden_apple', 'enchanted_golden_apple', 'carrot', 'golden_carrot',
  'potato', 'baked_potato', 'beetroot', 'beetroot_soup', 'mushroom_stew', 'rabbit_stew',
  'melon_slice', 'sweet_berries', 'glow_berries', 'pumpkin_pie', 'cookie', 'cake',
  'pumpkin', 'melon',
  'honey_bottle', 'dried_kelp', 'wheat', 'wheat_seeds', 'pumpkin_seeds', 'melon_seeds',
  'beetroot_seeds', 'sugar', 'sugar_cane', 'egg', 'bone_meal', 'milk_bucket',
  'beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon', 'tropical_fish',
  'pufferfish', 'rotten_flesh',
]);

const CAT_ORES_EXACT = new Set([
  'coal', 'charcoal', 'diamond', 'emerald', 'lapis_lazuli', 'redstone', 'quartz',
  'amethyst_shard', 'prismarine_shard', 'prismarine_crystals', 'glowstone_dust',
  'blaze_rod', 'blaze_powder', 'ender_pearl', 'ender_eye', 'ghast_tear', 'slime_ball',
  'gunpowder', 'string', 'leather', 'feather', 'bone', 'ink_sac', 'glow_ink_sac',
  'clay_ball', 'brick', 'nether_brick', 'flint', 'paper', 'book', 'enchanted_book',
  'name_tag', 'saddle', 'torch', 'soul_torch', 'lantern', 'soul_lantern',
  'bucket', 'water_bucket', 'lava_bucket',
]);

const CAT_STONE_EXACT = new Set([
  'cobblestone', 'mossy_cobblestone', 'cobbled_deepslate', 'stone', 'smooth_stone',
  'stone_bricks', 'deepslate', 'deepslate_bricks', 'andesite', 'diorite', 'granite',
  'tuff', 'bricks', 'mud_bricks', 'nether_bricks', 'sandstone', 'red_sandstone',
  'basalt', 'blackstone', 'netherrack', 'obsidian', 'dirt', 'coarse_dirt', 'rooted_dirt',
  'grass_block', 'mud', 'packed_mud', 'clay', 'sand', 'red_sand', 'gravel', 'glass', 'glass_pane',
  'furnace', 'blast_furnace', 'smoker',
]);

const UNSTACKABLE_EXACT = new Set([
  ...EXACT_ESSENTIALS,
  'minecart', 'saddle', 'potion', 'splash_potion', 'lingering_potion',
  'enchanted_book', 'writable_book', 'written_book',
  'water_bucket', 'lava_bucket', 'milk_bucket', 'powder_snow_bucket',
  'mushroom_stew', 'rabbit_stew', 'beetroot_soup', 'suspicious_stew', 'cake',
  'banner', 'shulker_box', 'bundle', 'spyglass', 'brush', 'goat_horn',
  'horse_armor', 'wolf_armor',
]);

const STACK_16_EXACT = new Set([
  'egg', 'snowball', 'ender_pearl', 'bucket', 'honey_bottle', 'armor_stand',
]);

function estimateStackSize(rawName) {
  const n = normName(rawName);
  if (!n) return 64;
  if (STACK_16_EXACT.has(n) || n.endsWith('_sign') || n.endsWith('_hanging_sign')) return 16;
  if (
    UNSTACKABLE_EXACT.has(n) ||
    TOOL_OR_ARMOR_SUFFIXES.some((s) => n.endsWith(s)) ||
    n.endsWith('_bed') ||
    n.endsWith('_boat') ||
    n.endsWith('_chest_boat') ||
    n.endsWith('_raft') ||
    n.endsWith('_minecart') ||
    n.endsWith('_bucket') ||
    n.endsWith('_banner') ||
    n.endsWith('_shulker_box') ||
    n.endsWith('_horse_armor') ||
    n.startsWith('music_disc_')
  ) {
    return 1;
  }
  return 64;
}

function sumItemCounts(items) {
  let total = 0;
  for (const it of items || []) {
    if (it && it.count > 0) total += it.count;
  }
  return total;
}

function computeChestPartialRoom(chest, itemName) {
  if (chest.partialRooms && typeof chest.partialRooms[itemName] === 'number') {
    return Math.max(0, chest.partialRooms[itemName]);
  }
  let total = 0;
  for (const it of chest.items || []) {
    if (it && it.itemName === itemName && it.count > 0) total += it.count;
  }
  if (total <= 0) return 0;
  const ss = estimateStackSize(itemName);
  if (ss <= 1) return 0;
  const rem = total % ss;
  return rem === 0 ? 0 : ss - rem;
}

function canChestAcceptItem(chest, itemName) {
  return chest.emptySlots > 0 || computeChestPartialRoom(chest, itemName) > 0;
}

function estimateMinSlots(items) {
  let slots = 0;
  for (const it of items || []) {
    if (!it || !(it.count > 0)) continue;
    slots += Math.ceil(it.count / estimateStackSize(it.itemName));
  }
  return slots;
}

function mergeItemsDelta(items, deltas, sign) {
  const m = new Map();
  const order = [];
  for (const it of items || []) {
    if (!it || !it.itemName || !(it.count > 0)) continue;
    if (!m.has(it.itemName)) order.push(it.itemName);
    m.set(it.itemName, (m.get(it.itemName) || 0) + it.count);
  }
  for (const d of deltas || []) {
    if (!d || !d.itemName || !(d.count > 0)) continue;
    if (!m.has(d.itemName)) order.push(d.itemName);
    const next = (m.get(d.itemName) || 0) + sign * d.count;
    if (next <= 0) m.delete(d.itemName);
    else m.set(d.itemName, next);
  }
  return order
    .filter((name) => (m.get(name) || 0) > 0)
    .map((itemName) => ({ itemName, count: m.get(itemName) }));
}

function applyContainerPayload(chest, payload, deltaOps, deltaSign) {
  if (payload && typeof payload.emptySlots === 'number' && Number.isFinite(payload.emptySlots)) {
    chest.emptySlots = Math.max(0, Math.floor(payload.emptySlots));
  }
  if (payload && Array.isArray(payload.items)) {
    chest.items = payload.items
      .map((it) => ({ itemName: normName(it.itemName), count: Number(it.count) || 0 }))
      .filter((it) => it.itemName && it.count > 0);
  } else if (Array.isArray(deltaOps) && deltaOps.length > 0) {
    chest.items = mergeItemsDelta(chest.items, deltaOps, deltaSign);
  }
  if (payload && payload.partialRooms && typeof payload.partialRooms === 'object' && !Array.isArray(payload.partialRooms)) {
    chest.partialRooms = { ...payload.partialRooms };
  } else if (chest.partialRooms !== null && Array.isArray(deltaOps) && deltaOps.length > 0) {
    // 若底层未返回 partialRooms 快照，回退为基于 items 的估算
    chest.partialRooms = null;
  }
  chest.itemSig = chest.items.map((it) => `${it.itemName}:${it.count}`).sort().join(',');
}

function classifyItemCat(rawName) {
  const n = normName(rawName);
  if (!n) return 'misc';
  if (
    EXACT_ESSENTIALS.has(n) ||
    TOOL_OR_ARMOR_SUFFIXES.some((s) => n.endsWith(s)) ||
    n === 'arrow' || n === 'spectral_arrow' || n === 'tipped_arrow' || n === 'lead'
  ) return 'gear';
  if (CAT_FOOD_EXACT.has(n) || n.startsWith('cooked_') || n.endsWith('_seeds')) return 'food';
  if (
    CAT_ORES_EXACT.has(n) || n.startsWith('raw_') || n.endsWith('_ore') ||
    n.endsWith('_ingot') || n.endsWith('_nugget') || n.endsWith('_shard') ||
    n === 'iron_block' || n === 'gold_block' || n === 'diamond_block' || n === 'coal_block' ||
    n === 'copper_block' || n === 'emerald_block' || n === 'redstone_block' ||
    n === 'lapis_block' || n === 'netherite_scrap' || n === 'netherite_block'
  ) return 'ores';
  if (
    n === 'stick' || n === 'bamboo' || n === 'ladder' || n === 'crafting_table' ||
    n === 'chest' || n === 'trapped_chest' || n === 'barrel' || n === 'bookshelf' || n === 'scaffolding' ||
    n.endsWith('_log') || n.endsWith('_wood') || n.endsWith('_planks') ||
    n.endsWith('_stairs') || n.endsWith('_slab') || n.endsWith('_fence') ||
    n.endsWith('_fence_gate') || n.endsWith('_door') || n.endsWith('_trapdoor') ||
    n.endsWith('_sign') || n.endsWith('_hanging_sign') ||
    n.endsWith('_boat') || n.endsWith('_raft') || n.endsWith('_bed')
  ) return 'wood';
  if (
    CAT_STONE_EXACT.has(n) || n.endsWith('_terracotta') || n.endsWith('_concrete') ||
    n.endsWith('_stained_glass') || n.endsWith('_stained_glass_pane') || n.endsWith('_wall')
  ) return 'stone';
  return 'misc';
}

function noteOrgProgress(api, label) {
  if (typeof api.actions.noteProgress === 'function') {
    try {
      const p = api.actions.noteProgress({ label });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // ignore
    }
  }
}

function computeDominantCategory(items) {
  const counts = new Map();
  for (const it of items || []) {
    if (!it || !it.itemName || !(it.count > 0)) continue;
    const cat = classifyItemCat(it.itemName);
    counts.set(cat, (counts.get(cat) || 0) + it.count);
  }
  let bestCat = null;
  let bestCount = 0;
  for (const [cat, cnt] of counts.entries()) {
    if (cnt > bestCount) {
      bestCat = cat;
      bestCount = cnt;
    }
  }
  return bestCat;
}

async function discoverSmartChestCandidates(api, searchRadius) {
  const vitals = await api.sense.vitals().catch(() => null);
  const selfPos = vitals?.position ?? null;
  const distFromSelf = (p) => (selfPos ? distToBlockCenter(selfPos, p) : 0);

  const byKey = new Map();
  const partnerToPrimary = new Map();

  const registerCandidate = (pos, info) => {
    const pk = posKey(pos);
    const mapped = partnerToPrimary.get(pk);
    const targetKey = mapped ?? pk;
    let entry = byKey.get(targetKey);
    if (!entry) {
      entry = {
        pos,
        distance: distFromSelf(pos),
        itemNames: new Set(),
        dominantCat: null,
        signCat: null,
        partnerKey: null,
      };
      byKey.set(targetKey, entry);
    }
    if (info.partnerPos) {
      const partnerP = normalizePos(info.partnerPos);
      if (partnerP) {
        const partnerK = posKey(partnerP);
        if (partnerK !== targetKey) {
          partnerToPrimary.set(partnerK, targetKey);
          entry.partnerKey = partnerK;
        }
      }
    }
    if (Array.isArray(info.items) && info.items.length > 0) {
      const normalized = [];
      for (const it of info.items) {
        if (!it) continue;
        const name = normName(it.itemName ?? it.name ?? '');
        const count = Number(it.count) || 0;
        if (name && count > 0) {
          entry.itemNames.add(name);
          normalized.push({ itemName: name, count });
        }
      }
      if (normalized.length > 0 && entry.dominantCat === null) {
        entry.dominantCat = computeDominantCategory(normalized);
      }
    }
    if (info.signCat && entry.signCat === null) {
      entry.signCat = info.signCat;
    }
    const d = distFromSelf(pos);
    if (d < entry.distance) entry.distance = d;
  };

  if (typeof api.sense.worldLedger === 'function') {
    const res = await api.sense.worldLedger({ action: 'list_containers', limit: 32 }).catch(() => null);
    const containers = Array.isArray(res?.containers) ? res.containers : [];
    for (const c of containers) {
      if (!c || c.stale === true) continue;
      if (isFurnaceName(c.containerType)) continue;
      const p = normalizePos(c.pos ?? c.position);
      if (!p) continue;
      if (selfPos && distFromSelf(p) > searchRadius) continue;
      registerCandidate(p, { items: c.items, partnerPos: c.partnerPos });
    }
  }

  if (typeof api.sense.findUtilityBlock === 'function') {
    const exclude = [];
    for (let k = 0; k < 8 && !api.aborted; k += 1) {
      const found = await api.sense.findUtilityBlock({
        kind: 'chest',
        maxDistance: searchRadius,
        excludePositions: exclude,
      }).catch(() => null);
      if (!found?.found || !found.position) break;
      const p = normalizePos(found.position);
      if (!p) break;
      exclude.push(p);
      const signCat = await detectAdjacentSignCategory(api, p);
      registerCandidate(p, { signCat });
    }
  }

  return [...byKey.values()].sort((a, b) => a.distance - b.distance);
}

async function discoverPreferredFetchPositions(api, searchRadius, wantedNames) {
  if (typeof api.sense.worldLedger !== 'function' || !wantedNames || wantedNames.size === 0) {
    return [];
  }
  const vitals = await api.sense.vitals().catch(() => null);
  const selfPos = vitals?.position ?? null;
  const distFromSelf = (p) => (selfPos ? distToBlockCenter(selfPos, p) : 0);

  const res = await api.sense.worldLedger({ action: 'list_containers', limit: 32 }).catch(() => null);
  const containers = Array.isArray(res?.containers) ? res.containers : [];
  const seen = new Set();
  const matched = [];
  for (const c of containers) {
    if (!c || c.stale === true) continue;
    if (isFurnaceName(c.containerType)) continue;
    const p = normalizePos(c.pos ?? c.position);
    if (!p) continue;
    const d = distFromSelf(p);
    if (selfPos && d > searchRadius) continue;
    const pk = posKey(p);
    const partnerP = normalizePos(c.partnerPos);
    const partnerK = partnerP ? posKey(partnerP) : null;
    if (seen.has(pk) || (partnerK && seen.has(partnerK))) continue;
    const items = Array.isArray(c.items) ? c.items : [];
    const hit = items.some((it) => it && (Number(it.count) || 0) > 0 && wantedNames.has(normName(it.itemName ?? it.name ?? '')));
    if (!hit) continue;
    seen.add(pk);
    if (partnerK) seen.add(partnerK);
    matched.push({ pos: p, distance: d });
  }
  matched.sort((a, b) => a.distance - b.distance);
  return matched.map((m) => m.pos);
}

function parseSignCategoryHint(text) {
  const s = String(text || '').toLowerCase();
  if (!s.trim()) return null;
  if (/工具|武器|装备|护甲|tool|gear|weapon|armor/.test(s)) return 'gear';
  if (/食|肉|粮|农|种|菜|鱼|food|crop|farm|seed/.test(s)) return 'food';
  if (/矿|铁|金|钻|煤|红石|珍|ore|mineral|ingot|gem/.test(s)) return 'ores';
  if (/木|树|原木|木板|wood|log|plank/.test(s)) return 'wood';
  if (/石|砖|泥|土|沙|玻|建|stone|cobble|brick|dirt/.test(s)) return 'stone';
  if (/杂|装饰|其他|misc|other/.test(s)) return 'misc';
  return null;
}

async function detectAdjacentSignCategory(api, chestPos) {
  if (typeof api.sense.inspectBlock !== 'function') return null;
  const offsets = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
  for (const [dx, dy, dz] of offsets) {
    if (api.aborted) return null;
    const info = await api.sense.inspectBlock({
      position: { x: chestPos.x + dx, y: chestPos.y + dy, z: chestPos.z + dz },
    }).catch(() => null);
    if (!info || !normName(info.name).includes('sign')) continue;
    const txt = [info.signText, info.frontText, info.backText, info.text].filter(Boolean).join(' ');
    const cat = parseSignCategoryHint(txt);
    if (cat) return cat;
  }
  return null;
}

async function runOrganizeChests(api, pinnedPos, searchRadius) {
  const MAX_ORGANIZE_CHESTS = 12;
  const MAX_SCAN_ATTEMPTS = 28;
  const MAX_TRIPS_PER_PAIR = 8;
  const MAX_TOTAL_TRIPS = 24;

  const seenKeys = new Set();
  const exclude = [];
  const chests = [];

  const inspectCandidate = async (pos) => {
    if (api.aborted) return { aborted: true, reason: 'aborted' };
    const mv = await moveNearIfNeeded(api, pos, 2.8, 10_000);
    if (api.aborted || mv.outcome === 'interrupted') {
      return { aborted: true, reason: mv.reason ?? 'aborted' };
    }
    const ins = await api.actions.useChest({ position: pos, action: 'inspect' });
    if (api.aborted || ins?.outcome === 'interrupted') {
      return { aborted: true, reason: ins?.reason ?? 'aborted' };
    }
    if (!isActionOk(ins)) return { ok: false };
    const pl = ins.output && typeof ins.output === 'object' ? ins.output : ins;
    const cType = normName(pl.containerType ?? 'chest');
    const slotsTotal = Number(pl.slotsTotal) || 27;
    const emptySlots = Number(pl.emptySlots) || 0;
    const itemsList = Array.isArray(pl.items) ? pl.items : [];
    const normalizedItems = itemsList
      .map((it) => ({ itemName: normName(it.itemName), count: Number(it.count) || 0 }))
      .filter((it) => it.itemName && it.count > 0);
    const itemSig = normalizedItems.map((it) => `${it.itemName}:${it.count}`).sort().join(',');
    const dupPrev = slotsTotal >= 54
      ? chests.find((prev) =>
          prev.containerType === cType &&
          prev.slotsTotal === slotsTotal &&
          prev.pos.y === pos.y &&
          Math.abs(prev.pos.x - pos.x) + Math.abs(prev.pos.z - pos.z) === 1 &&
          prev.itemSig === itemSig)
      : null;
    if (dupPrev) {
      if (!dupPrev.signCat) {
        const halfSign = await detectAdjacentSignCategory(api, pos);
        if (halfSign) {
          dupPrev.signCat = halfSign;
          dupPrev.assignedCat = halfSign;
        }
      }
      return { ok: true, deduped: true };
    }
    const signCat = await detectAdjacentSignCategory(api, pos);
    const partialRooms =
      pl.partialRooms && typeof pl.partialRooms === 'object' && !Array.isArray(pl.partialRooms)
        ? { ...pl.partialRooms }
        : null;
    chests.push({
      index: chests.length,
      pos,
      containerType: cType,
      slotsTotal,
      emptySlots,
      items: normalizedItems,
      initialItemCount: sumItemCounts(normalizedItems),
      partialRooms,
      itemSig,
      signCat,
      assignedCat: signCat,
    });
    noteOrgProgress(api, 'organize_inspect');
    return { ok: true, deduped: false };
  };

  if (pinnedPos) {
    seenKeys.add(posKey(pinnedPos));
    exclude.push(pinnedPos);
    const res = await inspectCandidate(pinnedPos);
    if (res.aborted) return { ok: false, outcome: 'interrupted', reason: res.reason };
  }

  let scannedRaw = pinnedPos ? 1 : 0;
  if (typeof api.sense.findUtilityBlock === 'function') {
    while (scannedRaw < MAX_SCAN_ATTEMPTS && chests.length < MAX_ORGANIZE_CHESTS && !api.aborted) {
      const found = await api.sense.findUtilityBlock({
        kind: 'chest',
        maxDistance: searchRadius,
        excludePositions: exclude,
      }).catch(() => null);
      if (!found?.found || !found.position) break;
      const p = normalizePos(found.position);
      if (!p) break;
      const pk = posKey(p);
      exclude.push(p);
      scannedRaw += 1;
      if (seenKeys.has(pk)) continue;
      seenKeys.add(pk);
      const res = await inspectCandidate(p);
      if (res.aborted) return { ok: false, outcome: 'interrupted', reason: res.reason };
    }
  }

  if (scannedRaw === 0) {
    return { ok: false, outcome: 'failure', reason: 'no_chest_found', detail: '附近未找到可整理的箱子或木桶' };
  }
  if (chests.length === 0) {
    return { ok: false, outcome: 'failure', reason: 'no_reachable_chest', detail: '未能打开附近任何箱子进行整理' };
  }

  let preStacksMerged = 0;
  let preSwaps = 0;
  for (const c of chests) {
    if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
    if (c.emptySlots <= 1 && (c.slotsTotal - c.emptySlots) > estimateMinSlots(c.items)) {
      await moveNearIfNeeded(api, c.pos, 2.8, 10_000);
      if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
      const preSort = await api.actions.useChest({ position: c.pos, action: 'sort' });
      if (api.aborted || preSort?.outcome === 'interrupted') {
        return { ok: false, outcome: 'interrupted', reason: preSort?.reason ?? 'aborted' };
      }
      if (isActionOk(preSort)) {
        const psOut = preSort.output && typeof preSort.output === 'object' ? preSort.output : preSort;
        preStacksMerged += Number(psOut?.stacksMerged) || 0;
        preSwaps += Number(psOut?.swapsPerformed) || 0;
        applyContainerPayload(c, psOut, null, 0);
      }
    }
  }

  // 读取自身背包以保护随身不可堆叠工具/武器/护甲不被误存
  const initialBag = typeof api.sense.inventory === 'function'
    ? await api.sense.inventory({}).catch(() => null)
    : null;
  const ownUnstackableNames = new Set();
  for (const it of initialBag?.items ?? []) {
    if (!it || !it.name || !(it.count > 0)) continue;
    const n = normName(it.name);
    if (n && estimateStackSize(n) === 1) ownUnstackableNames.add(n);
  }

  let totalCrossMoved = 0;
  let totalTrips = 0;
  let skippedFullBag = false;
  const crossMoves = [];

  if (chests.length >= 2) {
    const activeCatTotals = new Map();
    const chestCatCounts = new Map();
    for (const c of chests) {
      const catCounts = new Map();
      for (const it of c.items) {
        const cat = classifyItemCat(it.itemName);
        catCounts.set(cat, (catCounts.get(cat) || 0) + it.count);
        activeCatTotals.set(cat, (activeCatTotals.get(cat) || 0) + it.count);
      }
      chestCatCounts.set(c, catCounts);
    }

    const coveredCats = new Set(chests.filter((c) => c.assignedCat).map((c) => c.assignedCat));
    for (const c of chests) {
      if (c.assignedCat || c.items.length === 0) continue;
      const catCounts = chestCatCounts.get(c);
      const ranked = [...catCounts.entries()].sort((a, b) => b[1] - a[1]);
      let picked = null;
      for (const [cat] of ranked) {
        if (!coveredCats.has(cat)) {
          picked = cat;
          break;
        }
      }
      // 若该箱涉及类别均已有归属箱，留空 assignedCat 标记为溢出/可清空箱，便于并入主箱
      if (picked !== null) {
        c.assignedCat = picked;
        coveredCats.add(picked);
      }
    }

    const catToChests = new Map();
    for (const c of chests) {
      if (!c.assignedCat) continue;
      if (!catToChests.has(c.assignedCat)) catToChests.set(c.assignedCat, []);
      catToChests.get(c.assignedCat).push(c);
    }
    for (const [cat, list] of catToChests.entries()) {
      list.sort((a, b) => {
        const aSign = a.signCat === cat ? 1 : 0;
        const bSign = b.signCat === cat ? 1 : 0;
        if (aSign !== bSign) return bSign - aSign;
        const aCnt = chestCatCounts.get(a)?.get(cat) || 0;
        const bCnt = chestCatCounts.get(b)?.get(cat) || 0;
        if (aCnt !== bCnt) return bCnt - aCnt;
        return a.index - b.index;
      });
    }

    // 对没有专属类别箱的零散物品，选定单一目标箱集中存放
    const fallbackItemTarget = new Map();
    const miscHome = catToChests.get('misc')?.[0] ?? null;
    const itemStats = new Map();
    for (const c of chests) {
      for (const it of c.items) {
        const cat = classifyItemCat(it.itemName);
        if (catToChests.has(cat)) continue;
        if (!itemStats.has(it.itemName)) itemStats.set(it.itemName, []);
        itemStats.get(it.itemName).push({ chest: c, count: it.count });
      }
    }
    for (const [itemName, holders] of itemStats.entries()) {
      if (miscHome) {
        fallbackItemTarget.set(itemName, miscHome);
        continue;
      }
      holders.sort(
        (a, b) =>
          b.count - a.count ||
          b.chest.emptySlots - a.chest.emptySlots ||
          a.chest.index - b.chest.index,
      );
      fallbackItemTarget.set(itemName, holders[0].chest);
    }

    const pickTargetChest = (src, itemName) => {
      const cat = classifyItemCat(itemName);
      if (catToChests.has(cat)) {
        const homes = catToChests.get(cat);
        const srcHomeIdx = homes.indexOf(src);
        const candidates = srcHomeIdx < 0 ? homes : homes.slice(0, srcHomeIdx);
        for (const dst of candidates) {
          if (dst !== src && canChestAcceptItem(dst, itemName)) return dst;
        }
        return null;
      }
      const dst = fallbackItemTarget.get(itemName) ?? null;
      return dst && dst !== src && canChestAcceptItem(dst, itemName) ? dst : null;
    };

    // 先搬空无主溢出箱，再归整其余箱子
    const orderedSources = [
      ...chests.filter((c) => !c.assignedCat),
      ...chests.filter((c) => Boolean(c.assignedCat)),
    ];

    for (const src of orderedSources) {
      if (api.aborted || totalTrips >= MAX_TOTAL_TRIPS) break;
      const byDst = new Map();
      for (const it of src.items) {
        if (ownUnstackableNames.has(it.itemName)) continue;
        const dst = pickTargetChest(src, it.itemName);
        if (!dst) continue;
        if (!byDst.has(dst)) byDst.set(dst, []);
        byDst.get(dst).push({ itemName: it.itemName, count: it.count });
      }

      for (const [dst, initialList] of byDst.entries()) {
        if (api.aborted || totalTrips >= MAX_TOTAL_TRIPS) break;
        let pending = initialList.map((x) => ({ itemName: x.itemName, count: x.count }));
        let pairTrips = 0;

        while (pending.length > 0 && pairTrips < MAX_TRIPS_PER_PAIR && totalTrips < MAX_TOTAL_TRIPS && !api.aborted) {
          const bagNow = typeof api.sense.inventory === 'function'
            ? await api.sense.inventory({}).catch(() => null)
            : null;
          const freeBag = typeof bagNow?.emptySlots === 'number' ? bagNow.emptySlots : 4;
          const bagPartialRooms =
            bagNow?.partialSlotRooms && typeof bagNow.partialSlotRooms === 'object'
              ? bagNow.partialSlotRooms
              : {};

          let remainingBagSlots = Math.max(0, Math.min(freeBag, 12));
          const batch = [];
          const nextPending = [];

          for (const p of pending) {
            const ss = estimateStackSize(p.itemName);
            const partialInDst = computeChestPartialRoom(dst, p.itemName);
            const dstCap = dst.emptySlots > 0
              ? Math.max(1, dst.emptySlots) * ss + partialInDst
              : partialInDst;
            if (dstCap <= 0) {
              continue;
            }
            if (batch.length >= 12) {
              nextPending.push(p);
              continue;
            }
            const bagPartial = Number(bagPartialRooms[p.itemName]) || 0;
            const maxByBag = remainingBagSlots * ss + bagPartial;
            if (maxByBag <= 0) {
              nextPending.push(p);
              continue;
            }
            const takeCount = Math.min(p.count, dstCap, maxByBag);
            if (takeCount <= 0) {
              nextPending.push(p);
              continue;
            }
            const extraAfterPartial = Math.max(0, takeCount - bagPartial);
            const slotsUsed = extraAfterPartial > 0 ? Math.ceil(extraAfterPartial / ss) : 0;
            batch.push({ itemName: p.itemName, count: takeCount });
            remainingBagSlots = Math.max(0, remainingBagSlots - slotsUsed);
            nextPending.push(p);
          }

          if (batch.length === 0) {
            if (nextPending.length > 0 && freeBag < 1) skippedFullBag = true;
            break;
          }

          await moveNearIfNeeded(api, src.pos, 2.8, 10_000);
          if (api.aborted) break;
          const wRes = await api.actions.useChest({
            position: src.pos,
            action: 'withdraw',
            items: batch,
          });
          if (api.aborted || wRes?.outcome === 'interrupted') {
            return { ok: false, outcome: 'interrupted', reason: wRes?.reason ?? 'aborted' };
          }
          const wOut = wRes?.output && typeof wRes.output === 'object' ? wRes.output : wRes;
          const withdrawn = Array.isArray(wOut?.transferred)
            ? wOut.transferred
                .filter((t) => t && t.itemName && t.moved > 0)
                .map((t) => ({ itemName: normName(t.itemName), count: t.moved }))
            : [];
          if (withdrawn.length > 0) {
            applyContainerPayload(src, wOut, withdrawn, -1);
          } else {
            break;
          }

          await moveNearIfNeeded(api, dst.pos, 2.8, 10_000);
          if (api.aborted) break;
          const dRes = await api.actions.useChest({
            position: dst.pos,
            action: 'deposit',
            items: withdrawn,
          });
          if (api.aborted || dRes?.outcome === 'interrupted') {
            await moveNearIfNeeded(api, src.pos, 2.8, 8_000).catch(() => {});
            await api.actions.useChest({ position: src.pos, action: 'deposit', items: withdrawn }).catch(() => {});
            return { ok: false, outcome: 'interrupted', reason: dRes?.reason ?? 'aborted' };
          }
          const dOut = dRes?.output && typeof dRes.output === 'object' ? dRes.output : dRes;
          const depositedMap = new Map();
          const depositedDeltas = [];
          let depositedThisTrip = 0;
          for (const t of Array.isArray(dOut?.transferred) ? dOut.transferred : []) {
            if (t && t.itemName && t.moved > 0) {
              const n = normName(t.itemName);
              depositedMap.set(n, (depositedMap.get(n) || 0) + t.moved);
              depositedDeltas.push({ itemName: n, count: t.moved });
              depositedThisTrip += t.moved;
              totalCrossMoved += t.moved;
              if (crossMoves.length < 24) {
                crossMoves.push({
                  itemName: n,
                  count: t.moved,
                  from: src.pos,
                  to: dst.pos,
                  category: dst.assignedCat ?? classifyItemCat(n),
                });
              }
            }
          }
          applyContainerPayload(dst, dOut, depositedDeltas, 1);

          // 若目标箱塞不下有剩余，原路放回来源箱，避免杂物滞留自己背包
          const leftovers = [];
          const fullItems = new Set();
          for (const w of withdrawn) {
            const dep = depositedMap.get(w.itemName) || 0;
            if (w.count > dep) {
              leftovers.push({ itemName: w.itemName, count: w.count - dep });
              fullItems.add(w.itemName);
            }
          }
          if (leftovers.length > 0 && !api.aborted) {
            await moveNearIfNeeded(api, src.pos, 2.8, 8_000);
            if (!api.aborted) {
              const rRes = await api.actions.useChest({ position: src.pos, action: 'deposit', items: leftovers }).catch(() => null);
              const rOut = rRes?.output && typeof rRes.output === 'object' ? rRes.output : rRes;
              applyContainerPayload(src, rOut, leftovers, 1);
            }
          }

          pairTrips += 1;
          totalTrips += 1;
          noteOrgProgress(api, 'organize_transfer');

          if (depositedThisTrip === 0) break;

          const updatedPending = [];
          for (const p of nextPending) {
            if (fullItems.has(p.itemName)) continue;
            const dep = depositedMap.get(p.itemName) || 0;
            const rem = p.count - dep;
            if (rem > 0) updatedPending.push({ itemName: p.itemName, count: rem });
          }
          pending = updatedPending;
        }
      }
    }
  }

  // 逐箱内部合并堆叠 + 排序
  const sortedChests = [];
  let totalStacksMerged = preStacksMerged;
  let totalSwaps = preSwaps;
  let emptiedChests = 0;
  for (const c of chests) {
    if (api.aborted) break;
    await moveNearIfNeeded(api, c.pos, 2.8, 10_000);
    if (api.aborted) break;
    const sRes = await api.actions.useChest({ position: c.pos, action: 'sort' });
    if (api.aborted || sRes?.outcome === 'interrupted') {
      return { ok: false, outcome: 'interrupted', reason: sRes?.reason ?? 'aborted' };
    }
    const sOut = sRes?.output && typeof sRes.output === 'object' ? sRes.output : sRes;
    const merged = Number(sOut?.stacksMerged) || 0;
    const swaps = Number(sOut?.swapsPerformed) || 0;
    totalStacksMerged += merged;
    totalSwaps += swaps;
    applyContainerPayload(c, sOut, null, 0);
    if (c.initialItemCount > 0 && sumItemCounts(c.items) === 0) {
      emptiedChests += 1;
    }
    noteOrgProgress(api, 'organize_sort');
    sortedChests.push({
      position: c.pos,
      containerType: c.containerType,
      category: c.assignedCat ? (CAT_LABELS_CN[c.assignedCat] ?? c.assignedCat) : '综合',
      stacksMerged: merged,
      swapsPerformed: swaps,
      ...(typeof sOut?.emptySlots === 'number' ? { emptySlots: sOut.emptySlots } : {}),
    });
  }

  return {
    ok: true,
    outcome: 'success',
    status: 'organized',
    mode: 'organize',
    chestsOrganized: sortedChests.length,
    crossMovedCount: totalCrossMoved,
    tripsPerformed: totalTrips,
    emptiedChests,
    stacksMerged: totalStacksMerged,
    swapsPerformed: totalSwaps,
    chests: sortedChests,
    ...(skippedFullBag ? { skippedFullBag: true } : {}),
    ...(crossMoves.length > 0 ? { crossMoves } : {}),
  };
}

export async function run(api, params) {
  if (typeof api.actions.useChest !== 'function') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'use_chest_unavailable',
    };
  }

  const rawMode = String(params?.mode ?? params?.action ?? 'store').trim().toLowerCase();
  const action =
    rawMode === 'inspect'
      ? 'inspect'
      : rawMode === 'store' || rawMode === 'deposit'
        ? 'deposit'
        : rawMode === 'fetch' || rawMode === 'withdraw'
          ? 'withdraw'
          : rawMode === 'sort'
            ? 'sort'
            : rawMode === 'organize' || rawMode === 'tidy'
              ? 'organize'
              : null;
  if (action === null) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_mode',
      detail: `不支持的模式: ${rawMode}`,
    };
  }

  const explicitCount = validateCountField(params?.count);
  if (!explicitCount.ok) {
    return { ok: false, outcome: 'failure', reason: 'invalid_count' };
  }

  if (action === 'organize') {
    const pinnedOrg = normalizePos(params?.position ?? (params?.x !== undefined ? params : null));
    const orgRadius = Math.max(4, Math.min(32, Math.floor(Number(params?.searchRadius ?? 16) || 16)));
    return await runOrganizeChests(api, pinnedOrg, orgRadius);
  }

  let specs = null;
  let keptItems = [];
  if (action !== 'inspect' && action !== 'sort') {
    if (Array.isArray(params?.items)) {
      if (params.items.length === 0) {
        return { ok: false, outcome: 'failure', reason: 'invalid_items_list' };
      }
      specs = [];
      for (const entry of params.items) {
        if (!entry || typeof entry !== 'object') {
          return { ok: false, outcome: 'failure', reason: 'invalid_item' };
        }
        const name = normName(entry.itemName);
        if (!name) {
          return { ok: false, outcome: 'failure', reason: 'invalid_item' };
        }
        const c = validateCountField(entry.count);
        if (!c.ok) {
          return { ok: false, outcome: 'failure', reason: 'invalid_count' };
        }
        specs.push(c.count !== undefined ? { itemName: name, count: c.count } : { itemName: name });
      }
    } else if (params?.itemName !== undefined && params?.itemName !== null) {
      if (typeof params.itemName !== 'string') {
        return { ok: false, outcome: 'failure', reason: 'invalid_item' };
      }
      const name = normName(params.itemName);
      if (name !== '' && name !== 'all') {
        specs = [
          explicitCount.count !== undefined
            ? { itemName: name, count: explicitCount.count }
            : { itemName: name },
        ];
      }
    }

    if (specs === null) {
      if (action === 'withdraw') {
        const pinnedCheck = normalizePos(params?.position);
        if (!pinnedCheck || typeof api.actions.useFurnace !== 'function') {
          return { ok: false, outcome: 'failure', reason: 'missing_item_name' };
        }
        // 允许对显式坐标熔炉省略 itemName 直接取回全部成品（非熔炉仍报 missing_item_name）
        const probeRes = await api.actions.useChest({ position: pinnedCheck, action: 'inspect' });
        if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted', position: pinnedCheck };
        const probeBlock = readBlockNameFromFailure(probeRes);
        if (probeRes?.reason === 'not_a_container' && isFurnaceName(probeBlock)) {
          const mvRes = await moveNearIfNeeded(api, pinnedCheck, 2.8, 12_000);
          if (api.aborted || mvRes?.outcome === 'interrupted') {
            return { ok: false, outcome: 'interrupted', reason: mvRes?.reason ?? 'aborted', position: pinnedCheck };
          }
          const fRes = await api.actions.useFurnace({ position: pinnedCheck, action: 'take_output' });
          if (api.aborted || fRes?.outcome === 'interrupted') {
            return { ok: false, outcome: 'interrupted', reason: fRes?.reason ?? 'aborted', position: pinnedCheck };
          }
          if (isActionOk(fRes)) {
            const fp = fRes.output && typeof fRes.output === 'object' ? fRes.output : fRes;
            const taken = fp.takenOutput && typeof fp.takenOutput === 'object' ? fp.takenOutput : null;
            const takenCount = typeof taken?.count === 'number' ? taken.count : 0;
            return {
              ok: true,
              outcome: 'success',
              status: takenCount > 0 ? 'fetched' : 'empty_output',
              mode: rawMode,
              action,
              position: fp.position ?? pinnedCheck,
              containerType: probeBlock,
              totalCount: takenCount,
              ...(taken ? { transferred: [{ itemName: taken.name, requested: takenCount, moved: takenCount, partial: false }] } : {}),
              note: '已从熔炉取回成品（下次也可直接调用 smelt_item mode="take_output" / "take_all"）',
            };
          }
          return {
            ok: false,
            outcome: fRes?.outcome ?? 'failure',
            reason: fRes?.reason ?? 'furnace_failed',
            detail: fRes?.detail ?? '目标方块是熔炉，尝试取回成品未成功；可用 smelt_item({ mode: "take_output" | "take_all", position }) 操作',
            position: pinnedCheck,
            containerType: probeBlock,
          };
        }
        return { ok: false, outcome: 'failure', reason: 'missing_item_name' };
      }
      if (typeof api.sense.inventory !== 'function') {
        return { ok: false, outcome: 'failure', reason: 'inventory_unreadable' };
      }
      const inv = await api.sense.inventory();
      if (!inv || !inv.readable) {
        return { ok: false, outcome: 'failure', reason: 'inventory_unreadable' };
      }
      const keepEssentialGear = params?.keepEssentialGear !== false;
      const bulk = buildBulkDepositPlan(inv, keepEssentialGear);
      specs = bulk.specs;
      keptItems = bulk.keptItems;
      if (specs.length === 0) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'nothing_to_store',
          keptItems,
        };
      }
    }
  }

  const pinnedPos = normalizePos(params?.position);
  if (params?.position !== undefined && params?.position !== null && pinnedPos === null) {
    return { ok: false, outcome: 'failure', reason: 'invalid_position' };
  }

  const searchRadius = Math.max(4, Math.min(32, Number(params?.searchRadius) || 16));
  const excludePositions = [];
  let maxAttempts = pinnedPos ? 1 : 4;
  let lastFailure = null;

  const requestedMeta =
    specs !== null && specs.length === 1
      ? { itemName: specs[0].itemName }
      : specs !== null && specs.length > 1
        ? { items: specs }
        : {};

  let remainingSpecs = specs !== null ? specs.map((s) => ({ ...s })) : null;
  const aggregatedMap = new Map();
  const aggregatedOrder = [];
  let totalCountAll = 0;
  let lastSuccessPos = null;
  const visitedPositions = [];
  let lastContainerType = 'chest';
  let lastRemainingInContainer = undefined;

  const mergeTransferred = (batch, batchTransferred) => {
    const byName = new Map();
    if (Array.isArray(batchTransferred)) {
      for (const t of batchTransferred) {
        if (t && typeof t.itemName === 'string') {
          byName.set(t.itemName, t);
        }
      }
    }
    const nextRemaining = [];
    for (const spec of batch) {
      const entry = byName.get(spec.itemName);
      const moved = entry && typeof entry.moved === 'number' ? entry.moved : 0;
      const reportedReq =
        entry && typeof entry.requested === 'number' && entry.requested > 0
          ? entry.requested
          : spec.count ?? moved;
      const prev = aggregatedMap.get(spec.itemName);
      if (!prev) {
        aggregatedOrder.push(spec.itemName);
        aggregatedMap.set(spec.itemName, {
          itemName: spec.itemName,
          requested: spec.count ?? reportedReq,
          moved,
          ...(entry?.reason ? { reason: entry.reason } : {}),
        });
      } else {
        prev.moved += moved;
        if (prev.requested === 0 && reportedReq > 0) {
          prev.requested = reportedReq;
        }
        if (entry?.reason) {
          prev.reason = entry.reason;
        }
      }
      if (spec.count !== undefined) {
        const rem = spec.count - moved;
        const canRetryAnotherChest =
          rem > 0 &&
          ((action === 'deposit' && entry?.reason !== 'item_not_in_inventory' && entry?.reason !== 'unknown_item') ||
            (action === 'withdraw' && !pinnedPos && entry?.reason !== 'inventory_full' && entry?.reason !== 'unknown_item'));
        if (canRetryAnotherChest) {
          nextRemaining.push({ itemName: spec.itemName, count: rem });
        }
      } else if (action === 'withdraw' && moved === 0 && !pinnedPos && entry?.reason === 'item_not_in_chest') {
        nextRemaining.push({ itemName: spec.itemName });
      }
    }
    return nextRemaining;
  };

  const buildTransferredList = () =>
    aggregatedOrder.map((name) => {
      const e = aggregatedMap.get(name);
      return {
        itemName: e.itemName,
        requested: e.requested,
        moved: e.moved,
        partial: e.requested > 0 && e.moved > 0 && e.moved < e.requested,
        ...(((e.requested > 0 && e.moved < e.requested) || (e.moved === 0 && Boolean(e.reason))) && e.reason
          ? { reason: e.reason }
          : {}),
      };
    });

  // 未指定坐标时的智能分流：store 优先存入已有同类或告示牌匹配的箱子
  if (action === 'deposit' && !pinnedPos && remainingSpecs !== null && remainingSpecs.length > 0) {
    const smartCandidates = await discoverSmartChestCandidates(api, searchRadius);
    const hasUsefulInfo = smartCandidates.some((c) => c.itemNames.size > 0 || c.signCat !== null);
    if (hasUsefulInfo) {
      const matchedByChest = new Map();
      const unmatchedSpecs = [];
      for (const spec of remainingSpecs) {
        const cat = classifyItemCat(spec.itemName);
        let best = null;
        let bestScore = 0;
        for (const c of smartCandidates) {
          let score = 0;
          if (c.itemNames.has(spec.itemName)) score += 100;
          if (c.signCat === cat) score += 60;
          if (c.dominantCat === cat) score += 30;
          if (score > bestScore || (score > 0 && score === bestScore && best && c.distance < best.distance)) {
            best = c;
            bestScore = score;
          }
        }
        if (best && bestScore > 0) {
          const pk = posKey(best.pos);
          if (!matchedByChest.has(pk)) {
            matchedByChest.set(pk, { pos: best.pos, distance: best.distance, specs: [] });
          }
          matchedByChest.get(pk).specs.push(spec);
        } else {
          unmatchedSpecs.push(spec);
        }
      }

      if (matchedByChest.size > 0) {
        const orderedMatches = [...matchedByChest.values()].sort((a, b) => a.distance - b.distance);
        for (const target of orderedMatches) {
          if (api.aborted) {
            const transferred = buildTransferredList();
            return {
              ok: false,
              outcome: 'interrupted',
              reason: 'aborted',
              ...(lastSuccessPos !== null ? { position: lastSuccessPos } : {}),
              ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
              ...requestedMeta,
            };
          }
          const targetPos = target.pos;
          const moveRes = await moveNearIfNeeded(api, targetPos, 2.8, 12_000);
          if (api.aborted || moveRes.outcome === 'interrupted') {
            const transferred = buildTransferredList();
            return {
              ok: false,
              outcome: 'interrupted',
              reason: moveRes.reason ?? 'aborted',
              position: targetPos,
              ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
              ...requestedMeta,
            };
          }
          const vitalsAfterMove = await api.sense.vitals();
          const withinReach =
            vitalsAfterMove?.position &&
            distToBlockCenter(vitalsAfterMove.position, targetPos) <= 4.5;
          if (!isActionOk(moveRes) && !withinReach) {
            lastFailure = {
              ok: false,
              outcome: moveRes.outcome ?? 'failure',
              reason: moveRes.reason ?? 'cannot_reach_chest',
              position: targetPos,
              ...requestedMeta,
            };
            excludePositions.push({ x: targetPos.x, y: targetPos.y, z: targetPos.z });
            unmatchedSpecs.push(...target.specs);
            continue;
          }

          let chestQueue = target.specs.map((s) => ({ ...s }));
          let chestHitFull = false;
          while (chestQueue.length > 0) {
            if (api.aborted) break;
            const batch = chestQueue.slice(0, 27);
            const tail = chestQueue.slice(27);
            const res = await api.actions.useChest({
              position: targetPos,
              action: 'deposit',
              items: batch,
            });
            if (api.aborted || res?.outcome === 'interrupted') {
              const payload = res?.output && typeof res.output === 'object' ? res.output : res;
              if (Array.isArray(payload?.transferred)) {
                totalCountAll += typeof payload.totalCount === 'number' ? payload.totalCount : 0;
                mergeTransferred(batch, payload.transferred);
              }
              const transferred = buildTransferredList();
              return {
                ok: false,
                outcome: 'interrupted',
                reason: res?.reason ?? 'aborted',
                position: targetPos,
                ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
                ...requestedMeta,
              };
            }
            if (isActionOk(res)) {
              const payload = res.output && typeof res.output === 'object' ? res.output : res;
              const movedThisCall =
                typeof payload.totalCount === 'number' && Number.isFinite(payload.totalCount)
                  ? payload.totalCount
                  : 0;
              totalCountAll += movedThisCall;
              lastSuccessPos = payload.position ?? targetPos;
              lastContainerType = payload.containerType ?? lastContainerType;
              if (payload.remainingInContainer !== undefined) {
                lastRemainingInContainer = payload.remainingInContainer;
              }
              if (visitedPositions.length === 0 || posKey(visitedPositions[visitedPositions.length - 1]) !== posKey(targetPos)) {
                visitedPositions.push(lastSuccessPos);
              }
              const leftover = mergeTransferred(batch, payload.transferred);
              const hitFull =
                leftover.length > 0 &&
                Array.isArray(payload.transferred) &&
                payload.transferred.some((t) => t?.reason === 'container_full');
              if (hitFull) {
                chestHitFull = true;
                unmatchedSpecs.push(...leftover, ...tail);
                chestQueue = [];
                break;
              }
              chestQueue = [...leftover, ...tail];
              continue;
            }
            const reason = res?.reason ?? 'container_failed';
            const resOut = res?.output && typeof res.output === 'object' ? res.output : res;
            lastFailure = {
              ok: false,
              outcome: res?.outcome ?? 'failure',
              reason,
              position: targetPos,
              ...(resOut?.containerType ? { containerType: resOut.containerType } : {}),
              ...(keptItems.length > 0 ? { keptItems } : {}),
              ...requestedMeta,
            };
            chestHitFull = true;
            unmatchedSpecs.push(...batch, ...tail);
            chestQueue = [];
            break;
          }
          if (chestHitFull) {
            excludePositions.push({ x: targetPos.x, y: targetPos.y, z: targetPos.z });
          }
        }
        remainingSpecs = unmatchedSpecs;
      }
    }
  }

  let preferredFetchPositions = [];
  if (action === 'withdraw' && !pinnedPos && remainingSpecs !== null && remainingSpecs.length > 0) {
    const wantedNames = new Set(remainingSpecs.map((s) => s.itemName));
    preferredFetchPositions = await discoverPreferredFetchPositions(api, searchRadius, wantedNames);
    if (preferredFetchPositions.length > 0) {
      maxAttempts = Math.min(8, Math.max(4, preferredFetchPositions.length + 4));
    }
  }
  let preferredFetchIdx = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (remainingSpecs !== null && remainingSpecs.length === 0) break;
    if (api.aborted) {
      const transferred = buildTransferredList();
      return {
        ok: false,
        outcome: 'interrupted',
        reason: 'aborted',
        ...(lastSuccessPos !== null ? { position: lastSuccessPos } : {}),
        ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
        ...requestedMeta,
      };
    }

    let targetPos = pinnedPos;
    if (!targetPos) {
      const excludedSet = new Set(excludePositions.map(posKey));
      while (preferredFetchIdx < preferredFetchPositions.length) {
        const cand = preferredFetchPositions[preferredFetchIdx];
        preferredFetchIdx += 1;
        if (!excludedSet.has(posKey(cand))) {
          targetPos = cand;
          break;
        }
      }
    }
    if (!targetPos) {
      if (typeof api.sense.findUtilityBlock !== 'function') {
        return { ok: false, outcome: 'failure', reason: 'find_utility_unavailable', ...requestedMeta };
      }
      const rawContainerKind = typeof params?.containerKind === 'string' ? params.containerKind.trim().toLowerCase() : 'any';
      const preferredKind =
        rawContainerKind === 'ender_chest' || rawContainerKind === 'shulker_box' || rawContainerKind === 'chest'
          ? rawContainerKind
          : 'chest';
      let found = await api.sense.findUtilityBlock({
        kind: preferredKind,
        maxDistance: searchRadius,
        excludePositions,
      });
      if (
        (!found || !found.found || !found.position) &&
        rawContainerKind === 'any' &&
        (action === 'inspect' || action === 'withdraw')
      ) {
        found = await api.sense.findUtilityBlock({
          kind: 'ender_chest',
          maxDistance: searchRadius,
          excludePositions,
        });
      }
      if (!found || !found.found || !found.position) {
        if (totalCountAll > 0) break;
        if (lastFailure !== null) return lastFailure;
        return { ok: false, outcome: 'failure', reason: 'no_chest_found', ...requestedMeta };
      }
      targetPos = normalizePos(found.position);
      if (!targetPos) {
        if (totalCountAll > 0) break;
        return { ok: false, outcome: 'failure', reason: 'no_chest_found', ...requestedMeta };
      }
    }

    const moveRes = await moveNearIfNeeded(api, targetPos, 2.8, 12_000);
    if (api.aborted || moveRes.outcome === 'interrupted') {
      const transferred = buildTransferredList();
      return {
        ok: false,
        outcome: 'interrupted',
        reason: moveRes.reason ?? 'aborted',
        position: targetPos,
        ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
        ...requestedMeta,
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
        reason: moveRes.reason ?? 'cannot_reach_chest',
        position: targetPos,
        ...requestedMeta,
      };
      if (pinnedPos || moveRes.reason === 'out_of_autonomy_radius') {
        if (totalCountAll > 0) break;
        return failObj;
      }
      lastFailure = failObj;
      excludePositions.push({ x: targetPos.x, y: targetPos.y, z: targetPos.z });
      continue;
    }

    if (action === 'sort') {
      const res = await api.actions.useChest({
        position: targetPos,
        action: 'sort',
      });
      if (api.aborted || res?.outcome === 'interrupted') {
        return {
          ok: false,
          outcome: 'interrupted',
          reason: res?.reason ?? 'aborted',
          position: targetPos,
        };
      }
      if (isActionOk(res)) {
        const payload = res.output && typeof res.output === 'object' ? res.output : res;
        return {
          ok: true,
          outcome: 'success',
          status: 'sorted',
          mode: rawMode,
          action,
          position: payload.position ?? targetPos,
          containerType: payload.containerType ?? 'chest',
          stacksMerged: Number(payload.stacksMerged) || 0,
          swapsPerformed: Number(payload.swapsPerformed) || 0,
          clicksPerformed: Number(payload.clicksPerformed) || 0,
          ...(payload.items !== undefined ? { items: payload.items } : {}),
          ...(payload.slotsTotal !== undefined ? { slotsTotal: payload.slotsTotal } : {}),
          ...(payload.emptySlots !== undefined ? { emptySlots: payload.emptySlots } : {}),
        };
      }
      return {
        ok: false,
        outcome: res?.outcome ?? 'failure',
        reason: res?.reason ?? 'sort_failed',
        ...(res?.detail ? { detail: res.detail } : {}),
        position: targetPos,
      };
    }

    if (action === 'inspect') {
      const res = await api.actions.useChest({
        position: targetPos,
        action: 'inspect',
      });
      if (api.aborted || res?.outcome === 'interrupted') {
        return {
          ok: false,
          outcome: 'interrupted',
          reason: res?.reason ?? 'aborted',
          position: targetPos,
        };
      }
      if (isActionOk(res)) {
        const payload = res.output && typeof res.output === 'object' ? res.output : res;
        return {
          ok: true,
          outcome: 'success',
          status: 'inspected',
          mode: rawMode,
          action,
          position: payload.position ?? targetPos,
          containerType: payload.containerType ?? 'chest',
          ...(payload.items !== undefined ? { items: payload.items } : {}),
          ...(payload.slotsTotal !== undefined ? { slotsTotal: payload.slotsTotal } : {}),
          ...(payload.emptySlots !== undefined ? { emptySlots: payload.emptySlots } : {}),
        };
      }
      const failedBlock = readBlockNameFromFailure(res);
      if (res?.reason === 'not_a_container' && isFurnaceName(failedBlock) && typeof api.actions.useFurnace === 'function') {
        const fRes = await api.actions.useFurnace({ position: targetPos, action: 'inspect' });
        if (api.aborted || fRes?.outcome === 'interrupted') {
          return { ok: false, outcome: 'interrupted', reason: fRes?.reason ?? 'aborted', position: targetPos };
        }
        if (isActionOk(fRes)) {
          const fp = fRes.output && typeof fRes.output === 'object' ? fRes.output : fRes;
          return {
            ok: true,
            outcome: 'success',
            status: 'inspected',
            mode: rawMode,
            action,
            position: fp.position ?? targetPos,
            containerType: failedBlock,
            ...(fp.input !== undefined ? { input: fp.input } : {}),
            ...(fp.fuel !== undefined ? { fuel: fp.fuel } : {}),
            ...(fp.output !== undefined ? { output: fp.output } : {}),
            note: '目标为熔炉，已通过熔炉接口查看；取出炉内成品请用 smelt_item({ mode: "take_output", position }) 或 store_or_fetch_chest({ mode: "fetch", position })',
          };
        }
      }
      return {
        ok: false,
        outcome: res?.outcome ?? 'failure',
        reason: res?.reason ?? 'container_failed',
        ...(typeof res?.detail === 'string' && res.detail !== ''
          ? { detail: res.detail }
          : res?.reason === 'not_a_container' && isFurnaceName(failedBlock)
            ? { detail: `目标方块是熔炉（${failedBlock}），查看或取回成品请改用 smelt_item({ mode: "inspect" | "take_output" | "take_all", position })` }
            : {}),
        position: targetPos,
        ...(res?.containerType ? { containerType: res.containerType } : {}),
      };
    }

    let moveToNextChest = false;
    while (remainingSpecs !== null && remainingSpecs.length > 0) {
      if (api.aborted) {
        const transferred = buildTransferredList();
        return {
          ok: false,
          outcome: 'interrupted',
          reason: 'aborted',
          position: targetPos,
          ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
          ...requestedMeta,
        };
      }

      const batch = remainingSpecs.slice(0, 27);
      const tail = remainingSpecs.slice(27);
      const res = await api.actions.useChest({
        position: targetPos,
        action,
        items: batch,
      });
      if (api.aborted || res?.outcome === 'interrupted') {
        const payload = res?.output && typeof res.output === 'object' ? res.output : res;
        if (Array.isArray(payload?.transferred)) {
          totalCountAll += typeof payload.totalCount === 'number' ? payload.totalCount : 0;
          mergeTransferred(batch, payload.transferred);
        }
        const transferred = buildTransferredList();
        return {
          ok: false,
          outcome: 'interrupted',
          reason: res?.reason ?? 'aborted',
          position: targetPos,
          ...(totalCountAll > 0 ? { totalCount: totalCountAll, partial: true, transferred } : {}),
          ...requestedMeta,
        };
      }

      if (isActionOk(res)) {
        const payload = res.output && typeof res.output === 'object' ? res.output : res;
        const movedThisCall =
          typeof payload.totalCount === 'number' && Number.isFinite(payload.totalCount)
            ? payload.totalCount
            : 0;
        totalCountAll += movedThisCall;
        lastSuccessPos = payload.position ?? targetPos;
        lastContainerType = payload.containerType ?? lastContainerType;
        if (payload.remainingInContainer !== undefined) {
          lastRemainingInContainer = payload.remainingInContainer;
        }
        if (visitedPositions.length === 0 || posKey(visitedPositions[visitedPositions.length - 1]) !== posKey(targetPos)) {
          visitedPositions.push(lastSuccessPos);
        }

        const leftoverFromBatch = mergeTransferred(batch, payload.transferred);
        remainingSpecs = [...leftoverFromBatch, ...tail];

        const batchHitChestLimit =
          leftoverFromBatch.length > 0 &&
          Array.isArray(payload.transferred) &&
          payload.transferred.some(
            (t) =>
              (action === 'deposit' && t?.reason === 'container_full') ||
              (action === 'withdraw' && t?.reason === 'item_not_in_chest'),
          );
        if (batchHitChestLimit && !pinnedPos) {
          moveToNextChest = true;
          break;
        }
        if (leftoverFromBatch.length > 0 && pinnedPos) {
          break;
        }
        continue;
      }

      const reason = res?.reason ?? 'container_failed';
      const failedFurnaceBlock = readBlockNameFromFailure(res);
      if (reason === 'not_a_container' && isFurnaceName(failedFurnaceBlock)) {
        if (action === 'withdraw' && typeof api.actions.useFurnace === 'function') {
          const fRes = await api.actions.useFurnace({ position: targetPos, action: 'take_output' });
          if (api.aborted || fRes?.outcome === 'interrupted') {
            return { ok: false, outcome: 'interrupted', reason: fRes?.reason ?? 'aborted', position: targetPos };
          }
          if (isActionOk(fRes)) {
            const fp = fRes.output && typeof fRes.output === 'object' ? fRes.output : fRes;
            const taken = fp.takenOutput && typeof fp.takenOutput === 'object' ? fp.takenOutput : null;
            const takenCount = typeof taken?.count === 'number' ? taken.count : 0;
            return {
              ok: true,
              outcome: 'success',
              status: takenCount > 0 ? 'fetched' : 'empty_output',
              mode: rawMode,
              action,
              position: fp.position ?? targetPos,
              containerType: failedFurnaceBlock,
              totalCount: takenCount,
              ...(taken ? { transferred: [{ itemName: taken.name, requested: takenCount, moved: takenCount, partial: false }] } : {}),
              note: '已从熔炉取回成品（下次也可直接用 smelt_item mode="take_output" / "take_all"）',
            };
          }
          return {
            ok: false,
            outcome: fRes?.outcome ?? 'failure',
            reason: fRes?.reason ?? 'furnace_failed',
            detail: fRes?.detail ?? `目标方块是熔炉（${failedFurnaceBlock}），取回成品失败；请改用 smelt_item({ mode: "take_output" | "take_all", position })`,
            position: targetPos,
            containerType: failedFurnaceBlock,
          };
        }
        return {
          ok: false,
          outcome: 'failure',
          reason: 'not_a_container',
          detail: `目标方块是熔炉（${failedFurnaceBlock}），不支持存箱；装料烧炼或取回成品请改用 smelt_item({ mode: "smelt" | "inspect" | "take_output" | "take_all", position })`,
          position: targetPos,
          containerType: failedFurnaceBlock,
          ...requestedMeta,
        };
      }
      const resOut = res?.output && typeof res.output === 'object' ? res.output : res;
      const resolvedDetail =
        typeof res?.detail === 'string' && res.detail !== ''
          ? res.detail
          : typeof resOut?.detail === 'string' && resOut.detail !== ''
            ? resOut.detail
            : '';
      const failObj = {
        ok: false,
        outcome: res?.outcome ?? 'failure',
        reason,
        ...(resolvedDetail !== '' ? { detail: resolvedDetail } : {}),
        position: targetPos,
        ...(resOut?.containerType ? { containerType: resOut.containerType } : {}),
        ...(resOut?.remainingInContainer !== undefined ? { remainingInContainer: resOut.remainingInContainer } : {}),
        ...(resOut?.slotsTotal !== undefined ? { slotsTotal: resOut.slotsTotal } : {}),
        ...(resOut?.emptySlots !== undefined ? { emptySlots: resOut.emptySlots } : {}),
        ...(keptItems.length > 0 ? { keptItems } : {}),
        ...requestedMeta,
      };
      const tryAnotherChest =
        !pinnedPos &&
        ((action === 'deposit' && reason === 'container_full') ||
          (action === 'withdraw' && reason === 'item_not_in_chest'));
      if (tryAnotherChest) {
        lastFailure = failObj;
        moveToNextChest = true;
        break;
      }
      if (totalCountAll > 0) {
        lastFailure = failObj;
        break;
      }
      return failObj;
    }

    if (moveToNextChest && remainingSpecs !== null && remainingSpecs.length > 0) {
      excludePositions.push({ x: targetPos.x, y: targetPos.y, z: targetPos.z });
      continue;
    }
    break;
  }

  if (totalCountAll > 0) {
    if (remainingSpecs !== null && remainingSpecs.length > 0) {
      const tailReason =
        lastFailure?.reason ?? (action === 'deposit' ? 'container_full' : 'item_not_in_chest');
      for (const spec of remainingSpecs) {
        const prev = aggregatedMap.get(spec.itemName);
        if (!prev) {
          aggregatedOrder.push(spec.itemName);
          aggregatedMap.set(spec.itemName, {
            itemName: spec.itemName,
            requested: spec.count ?? 0,
            moved: 0,
            reason: tailReason,
          });
        } else if (!prev.reason && prev.moved === 0) {
          prev.reason = tailReason;
        }
      }
    }
    const transferred = buildTransferredList();
    const anyPartial =
      totalCountAll > 0 &&
      (transferred.some(
        (t) => (t.requested > 0 && t.moved < t.requested) || (t.moved === 0 && Boolean(t.reason)),
      ) ||
        (remainingSpecs !== null && remainingSpecs.length > 0));
    return {
      ok: true,
      outcome: 'success',
      status: action === 'deposit' ? 'stored' : 'fetched',
      mode: rawMode,
      action,
      position: lastSuccessPos ?? pinnedPos,
      ...(visitedPositions.length > 1 ? { visitedPositions } : {}),
      containerType: lastContainerType,
      totalCount: totalCountAll,
      partial: anyPartial,
      ...(specs !== null && specs.length === 1 ? { itemName: specs[0].itemName } : {}),
      transferred,
      ...(lastRemainingInContainer !== undefined ? { remainingInContainer: lastRemainingInContainer } : {}),
      ...(keptItems.length > 0 ? { keptItems } : {}),
    };
  }

  return lastFailure ?? { ok: false, outcome: 'failure', reason: 'no_chest_found', ...requestedMeta };
}
