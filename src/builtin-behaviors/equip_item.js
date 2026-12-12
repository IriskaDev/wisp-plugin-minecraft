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
      default: 'hand',
      description: '装备槽位：hand | off-hand | head | torso | legs | feet',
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

  const itemName = typeof params?.itemName === 'string' ? params.itemName.trim() : '';
  if (!itemName) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'missing_item_name',
      detail: '必须指定 itemName（物品名，如 stone_sword / iron_pickaxe）或传入 autoArmor: true',
    };
  }

  const destination = typeof params?.destination === 'string' && params.destination.trim()
    ? params.destination.trim()
    : 'hand';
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
