export const meta = {
  name: 'equip_item',
  description: '装备背包中的指定物品到目标槽位，或自动穿戴背包内最高阶护甲。',
  params: {
    itemName: {
      type: 'string',
      default: '',
      description: '要装备的物品名；当 autoArmor 为 true 时可留空',
    },
    destination: {
      type: 'string',
      description: '装备槽位：hand | off-hand | head | torso | legs | feet（默认 hand；兼容 slot / offhand / 副手 等常用别名）',
    },
    autoArmor: {
      type: 'boolean',
      default: false,
      description: '为 true 时自动扫描背包装备各部位最高阶护甲',
    },
  },
};

function isActionOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

const ARMOR_TIER_RANK = {
  netherite: 6,
  diamond: 5,
  iron: 4,
  chainmail: 3,
  turtle: 3,
  golden: 2,
  leather: 1,
};

const ARMOR_SLOTS = [
  { suffix: '_helmet', slot: 'head' },
  { suffix: '_chestplate', slot: 'torso' },
  { suffix: '_leggings', slot: 'legs' },
  { suffix: '_boots', slot: 'feet' },
];

function classifyArmor(itemName) {
  if (typeof itemName !== 'string') return null;
  if (itemName === 'turtle_helmet') {
    return { slot: 'head', rank: ARMOR_TIER_RANK.turtle, itemName };
  }
  for (let i = 0; i < ARMOR_SLOTS.length; i += 1) {
    const entry = ARMOR_SLOTS[i];
    if (itemName.endsWith(entry.suffix)) {
      const material = itemName.slice(0, itemName.length - entry.suffix.length);
      const rank = Object.hasOwn(ARMOR_TIER_RANK, material) ? ARMOR_TIER_RANK[material] : 1;
      return { slot: entry.slot, rank, itemName };
    }
  }
  return null;
}

const DESTINATION_ALIASES = {
  hand: 'hand',
  mainhand: 'hand',
  'main-hand': 'hand',
  main_hand: 'hand',
  right: 'hand',
  '主手': 'hand',
  '右手': 'hand',
  'off-hand': 'off-hand',
  offhand: 'off-hand',
  off_hand: 'off-hand',
  left: 'off-hand',
  '副手': 'off-hand',
  '左手': 'off-hand',
  head: 'head',
  helmet: 'head',
  '头': 'head',
  '头部': 'head',
  '头盔': 'head',
  torso: 'torso',
  chest: 'torso',
  chestplate: 'torso',
  body: 'torso',
  '胸': 'torso',
  '胸甲': 'torso',
  '上身': 'torso',
  legs: 'legs',
  leggings: 'legs',
  '腿': 'legs',
  '护腿': 'legs',
  feet: 'feet',
  boots: 'feet',
  '脚': 'feet',
  '靴子': 'feet',
};

const EQUIP_CN_ALIASES = {
  '盾牌': 'shield',
  '盾': 'shield',
  '火把': 'torch',
  '弓': 'bow',
  '弩': 'crossbow',
  '钓鱼竿': 'fishing_rod',
  '水桶': 'water_bucket',
  '打火石': 'flint_and_steel',
  '不死图腾': 'totem_of_undying',
  '鞘翅': 'elytra',
  '木剑': 'wooden_sword',
  '石剑': 'stone_sword',
  '铁剑': 'iron_sword',
  '金剑': 'golden_sword',
  '钻石剑': 'diamond_sword',
  '下界合金剑': 'netherite_sword',
  '木镐': 'wooden_pickaxe',
  '石镐': 'stone_pickaxe',
  '铁镐': 'iron_pickaxe',
  '金镐': 'golden_pickaxe',
  '钻石镐': 'diamond_pickaxe',
  '下界合金镐': 'netherite_pickaxe',
  '木斧': 'wooden_axe',
  '石斧': 'stone_axe',
  '铁斧': 'iron_axe',
  '金斧': 'golden_axe',
  '钻石斧': 'diamond_axe',
  '下界合金斧': 'netherite_axe',
  '木铲': 'wooden_shovel',
  '石铲': 'stone_shovel',
  '铁铲': 'iron_shovel',
  '钻石铲': 'diamond_shovel',
  '木锄': 'wooden_hoe',
  '石锄': 'stone_hoe',
  '铁锄': 'iron_hoe',
  '钻石锄': 'diamond_hoe',
};

function normalizeEquipItemName(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (Object.hasOwn(EQUIP_CN_ALIASES, trimmed)) return EQUIP_CN_ALIASES[trimmed];
  const lower = trimmed.toLowerCase();
  return lower.startsWith('minecraft:') ? lower.slice('minecraft:'.length) : lower;
}

function normalizeDestination(params) {
  const raw =
    typeof params?.destination === 'string' && params.destination.trim()
      ? params.destination.trim()
      : typeof params?.slot === 'string' && params.slot.trim()
        ? params.slot.trim()
        : typeof params?.hand === 'string' && params.hand.trim()
          ? params.hand.trim()
          : 'hand';
  const key = raw.toLowerCase();
  if (Object.hasOwn(DESTINATION_ALIASES, raw)) return DESTINATION_ALIASES[raw];
  if (Object.hasOwn(DESTINATION_ALIASES, key)) return DESTINATION_ALIASES[key];
  return raw;
}

export async function run(api, params) {
  if (params?.autoArmor !== undefined && typeof params.autoArmor !== 'boolean') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_param',
      detail: 'autoArmor 必须为布尔值 true 或 false',
    };
  }
  const autoArmor = params?.autoArmor === true;

  if (autoArmor) {
    if (typeof api.sense.inventory !== 'function') {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'inventory_unavailable',
      };
    }
    const inv = await api.sense.inventory();
    if (!inv || !inv.readable || !Array.isArray(inv.items)) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'inventory_unreadable',
      };
    }
    const bestBySlot = {
      head: null,
      torso: null,
      legs: null,
      feet: null,
    };
    for (let i = 0; i < inv.items.length; i += 1) {
      const it = inv.items[i];
      if (!it || !it.count || it.count <= 0) continue;
      const info = classifyArmor(it.name);
      if (!info) continue;
      const cur = bestBySlot[info.slot];
      if (!cur || info.rank > cur.rank) {
        bestBySlot[info.slot] = info;
      }
    }

    const wearingElytra =
      params?.replaceElytra !== true &&
      Array.isArray(inv.armor) &&
      inv.armor.some((g) => g && String(g.name || '').toLowerCase() === 'elytra');

    const equipped = [];
    const failed = [];
    const slots = ['head', 'torso', 'legs', 'feet'];
    for (let i = 0; i < slots.length; i += 1) {
      if (api.aborted) {
        return { ok: false, outcome: 'aborted', reason: 'aborted', equipped };
      }
      const slot = slots[i];
      if (slot === 'torso' && wearingElytra) continue;
      const pick = bestBySlot[slot];
      if (!pick) continue;
      const res = await api.actions.equip({ itemName: pick.itemName, destination: slot });
      if (isActionOk(res)) {
        equipped.push({ slot, itemName: pick.itemName });
      } else {
        failed.push({ slot, itemName: pick.itemName, reason: res?.reason ?? 'equip_failed' });
      }
    }

    if (equipped.length === 0 && failed.length === 0) {
      return {
        ok: true,
        outcome: 'noop',
        reason: 'no_armor_in_inventory',
        equipped: [],
      };
    }
    return {
      ok: equipped.length > 0,
      outcome: equipped.length > 0 ? 'success' : 'failure',
      reason: equipped.length > 0 ? null : (failed[0]?.reason ?? 'equip_failed'),
      equipped,
      failed,
    };
  }

  const itemName = normalizeEquipItemName(params?.itemName ?? params?.item ?? params?.name);
  if (!itemName) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'missing_item_name',
      detail: '必须指定 itemName（物品名，如 stone_sword / iron_pickaxe）或传入 autoArmor: true',
    };
  }

  const destination = normalizeDestination(params);
  const validDestinations = ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'];
  if (!validDestinations.includes(destination)) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_destination',
      itemName,
      destination,
      detail: `不支持的装备槽位：${destination}`,
    };
  }

  const res = await api.actions.equip({ itemName, destination });
  const ok = isActionOk(res);
  return {
    ok,
    outcome: res?.outcome ?? (ok ? 'success' : 'failure'),
    reason: ok ? null : (res?.reason ?? 'equip_failed'),
    itemName,
    destination,
    detail: res?.detail ?? null,
  };
}
