export const meta = {
  name: 'store_or_fetch_chest',
  description: '查看、存入、取出或整理附近/指定箱子与木桶中的物品（支持 sort 单箱合并排序、organize 多箱自动分类归仓，批量存箱默认保留必需工具、武器、护甲与随身食物）。',
  params: {
    mode: {
      type: 'string',
      default: 'store',
      description: '操作模式：inspect（查看）/ store（存入）/ fetch（取出）/ sort（单箱合并堆叠并按类别排整齐）/ organize（盘点附近多个箱子，按告示牌或主导类别跨箱归类并逐箱排整齐）',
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
      description: '未指定坐标时查找附近容器的半径（格，4–32）',
    },
    keepEssentialGear: {
      type: 'boolean',
      default: true,
      description: '批量 store 时是否保留工具、武器、护甲、盾牌、弓箭、少量火把与随身食物（默认 true）',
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
  'basalt', 'blackstone', 'netherrack', 'obsidian', 'dirt', 'coarse_dirt',
  'grass_block', 'mud', 'clay', 'sand', 'red_sand', 'gravel', 'glass', 'glass_pane',
  'furnace', 'blast_furnace', 'smoker',
]);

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
    n === 'iron_block' || n === 'gold_block' || n === 'diamond_block' || n === 'coal_block'
  ) return 'ores';
  if (
    n === 'stick' || n === 'bamboo' || n === 'ladder' || n === 'crafting_table' ||
    n === 'chest' || n === 'barrel' || n === 'bookshelf' || n === 'scaffolding' ||
    n.endsWith('_log') || n.endsWith('_wood') || n.endsWith('_planks') ||
    n.endsWith('_stairs') || n.endsWith('_slab') || n.endsWith('_fence') ||
    n.endsWith('_fence_gate') || n.endsWith('_door') || n.endsWith('_trapdoor') ||
    n.endsWith('_sign') || n.endsWith('_boat') || n.endsWith('_raft') || n.endsWith('_bed')
  ) return 'wood';
  if (
    CAT_STONE_EXACT.has(n) || n.endsWith('_terracotta') || n.endsWith('_concrete') ||
    n.endsWith('_stained_glass') || n.endsWith('_stained_glass_pane') || n.endsWith('_wall')
  ) return 'stone';
  return 'misc';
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
  const discovered = [];
  const seenKeys = new Set();
  const exclude = [];

  if (pinnedPos) {
    discovered.push(pinnedPos);
    seenKeys.add(posKey(pinnedPos));
    exclude.push(pinnedPos);
  }
  if (typeof api.sense.findUtilityBlock === 'function') {
    for (let k = 0; k < 10 && discovered.length < 6 && !api.aborted; k += 1) {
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
      if (seenKeys.has(pk)) continue;
      seenKeys.add(pk);
      discovered.push(p);
    }
  }
  if (discovered.length === 0) {
    return { ok: false, outcome: 'failure', reason: 'no_chest_found', detail: '附近未找到可整理的箱子或木桶' };
  }

  // 盘点每个箱子（自动合并去重双箱另一半，避免把同一个大箱子当成两个箱子互相搬运）
  const chests = [];
  for (const pos of discovered) {
    if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
    const mv = await moveNearIfNeeded(api, pos, 2.8, 10_000);
    if (api.aborted || mv.outcome === 'interrupted') {
      return { ok: false, outcome: 'interrupted', reason: mv.reason ?? 'aborted' };
    }
    const ins = await api.actions.useChest({ position: pos, action: 'inspect' });
    if (api.aborted || ins?.outcome === 'interrupted') {
      return { ok: false, outcome: 'interrupted', reason: ins?.reason ?? 'aborted' };
    }
    if (!isActionOk(ins)) continue;
    const pl = ins.output && typeof ins.output === 'object' ? ins.output : ins;
    const cType = normName(pl.containerType ?? 'chest');
    const slotsTotal = Number(pl.slotsTotal) || 27;
    const emptySlots = Number(pl.emptySlots) || 0;
    const itemsList = Array.isArray(pl.items) ? pl.items : [];
    const itemSig = itemsList.map((it) => `${normName(it.itemName)}:${it.count}`).sort().join(',');
    const isDoubleHalfDup = slotsTotal >= 54 && chests.some((prev) =>
      prev.containerType === cType &&
      prev.slotsTotal === slotsTotal &&
      prev.pos.y === pos.y &&
      Math.abs(prev.pos.x - pos.x) + Math.abs(prev.pos.z - pos.z) === 1 &&
      prev.itemSig === itemSig
    );
    if (isDoubleHalfDup) continue;
    const signCat = await detectAdjacentSignCategory(api, pos);
    chests.push({
      pos,
      containerType: cType,
      slotsTotal,
      emptySlots,
      items: itemsList.map((it) => ({ itemName: normName(it.itemName), count: Number(it.count) || 0 })).filter((it) => it.itemName && it.count > 0),
      itemSig,
      signCat,
      assignedCat: signCat,
    });
  }
  if (chests.length === 0) {
    return { ok: false, outcome: 'failure', reason: 'no_reachable_chest', detail: '未能打开附近任何箱子进行整理' };
  }

  let totalCrossMoved = 0;
  const crossMoves = [];

  // 2 个及以上独立箱子时，按告示牌或各箱主导类别分配分区并跨箱归类
  if (chests.length >= 2) {
    const takenCats = new Set(chests.filter((c) => c.assignedCat).map((c) => c.assignedCat));
    const catOrder = ['wood', 'stone', 'ores', 'food', 'gear', 'misc'];
    for (const c of chests) {
      if (c.assignedCat) continue;
      const catCounts = new Map();
      for (const it of c.items) {
        const cat = classifyItemCat(it.itemName);
        catCounts.set(cat, (catCounts.get(cat) || 0) + it.count);
      }
      const ranked = [...catCounts.entries()].sort((a, b) => b[1] - a[1]);
      let picked = null;
      for (const [cat] of ranked) {
        if (!takenCats.has(cat)) { picked = cat; break; }
      }
      if (!picked) {
        picked = catOrder.find((cat) => !takenCats.has(cat)) || (ranked[0]?.[0] ?? 'misc');
      }
      c.assignedCat = picked;
      takenCats.add(picked);
    }

    const catToChest = new Map();
    for (const c of chests) {
      if (c.assignedCat && !catToChest.has(c.assignedCat)) catToChest.set(c.assignedCat, c);
    }

    for (const src of chests) {
      if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
      const byDst = new Map();
      for (const it of src.items) {
        const cat = classifyItemCat(it.itemName);
        const dst = catToChest.get(cat);
        if (!dst || dst === src || dst.emptySlots <= 0) continue;
        if (!byDst.has(dst)) byDst.set(dst, []);
        byDst.get(dst).push(it);
      }
      for (const [dst, moveList] of byDst.entries()) {
        if (api.aborted) break;
        const bagNow = typeof api.sense.inventory === 'function' ? await api.sense.inventory({}).catch(() => null) : null;
        const freeBag = typeof bagNow?.emptySlots === 'number' ? bagNow.emptySlots : 4;
        if (freeBag < 1) continue;
        const batch = moveList.slice(0, Math.max(1, Math.min(freeBag, dst.emptySlots, 4)));
        if (batch.length === 0) continue;

        await moveNearIfNeeded(api, src.pos, 2.8, 10_000);
        if (api.aborted) break;
        const wRes = await api.actions.useChest({
          position: src.pos,
          action: 'withdraw',
          items: batch.map((b) => ({ itemName: b.itemName, count: b.count })),
        });
        if (api.aborted || wRes?.outcome === 'interrupted') {
          return { ok: false, outcome: 'interrupted', reason: wRes?.reason ?? 'aborted' };
        }
        const wOut = wRes?.output && typeof wRes.output === 'object' ? wRes.output : wRes;
        const withdrawn = Array.isArray(wOut?.transferred)
          ? wOut.transferred.filter((t) => t && t.itemName && t.moved > 0).map((t) => ({ itemName: normName(t.itemName), count: t.moved }))
          : [];
        if (withdrawn.length === 0) continue;

        await moveNearIfNeeded(api, dst.pos, 2.8, 10_000);
        if (api.aborted) break;
        const dRes = await api.actions.useChest({
          position: dst.pos,
          action: 'deposit',
          items: withdrawn,
        });
        const dOut = dRes?.output && typeof dRes.output === 'object' ? dRes.output : dRes;
        const depositedMap = new Map();
        for (const t of Array.isArray(dOut?.transferred) ? dOut.transferred : []) {
          if (t && t.itemName && t.moved > 0) {
            const n = normName(t.itemName);
            depositedMap.set(n, (depositedMap.get(n) || 0) + t.moved);
            totalCrossMoved += t.moved;
            if (crossMoves.length < 16) {
              crossMoves.push({ itemName: n, count: t.moved, from: src.pos, to: dst.pos, category: dst.assignedCat });
            }
          }
        }
        if (typeof dOut?.emptySlots === 'number') dst.emptySlots = dOut.emptySlots;

        // 若目标箱塞不下有剩余，原路放回来源箱，避免杂物滞留自己背包
        const leftovers = [];
        for (const w of withdrawn) {
          const dep = depositedMap.get(w.itemName) || 0;
          if (w.count > dep) leftovers.push({ itemName: w.itemName, count: w.count - dep });
        }
        if (leftovers.length > 0 && !api.aborted) {
          await moveNearIfNeeded(api, src.pos, 2.8, 8_000);
          if (!api.aborted) {
            await api.actions.useChest({ position: src.pos, action: 'deposit', items: leftovers }).catch(() => {});
          }
        }
      }
    }
  }

  // 逐箱内部合并堆叠 + 排序
  const sortedChests = [];
  let totalStacksMerged = 0;
  let totalSwaps = 0;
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
    stacksMerged: totalStacksMerged,
    swapsPerformed: totalSwaps,
    chests: sortedChests,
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
    const orgRadius = Math.max(4, Math.min(32, Math.floor(Number(params?.searchRadius ?? 12) || 12)));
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
  const maxAttempts = pinnedPos ? 1 : 4;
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

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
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
      if (typeof api.sense.findUtilityBlock !== 'function') {
        return { ok: false, outcome: 'failure', reason: 'find_utility_unavailable', ...requestedMeta };
      }
      const found = await api.sense.findUtilityBlock({
        kind: 'chest',
        maxDistance: searchRadius,
        excludePositions,
      });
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
