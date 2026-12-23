/**
 * 内置一次性 Task 脚本：主动进食背包中的安全食物补充饱食度或帮助自然回血（eat_food）。
 */

export const meta = {
  name: 'eat_food',
  description: '主动进食补充饱食度或回血：未指定 itemName 时优先熟食/果蔬（food<=6 自动用生肉/生鱼垫肚子，food<=2 可吃腐肉救急）；传 itemName 可直接吃任意食物（含生肉、生鱼、腐肉等）。',
  params: {
    itemName: {
      type: 'string',
      default: '',
      description: '可选：指定要吃的食物英文物品名（如 cooked_beef / mutton / rotten_flesh）；留空按熟食→极饿生肉/应急食物顺序自动选择',
    },
  },
};

const SAFE_FOOD_PRIORITY = [
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'cooked_rabbit',
  'cooked_salmon',
  'cooked_cod',
  'golden_carrot',
  'bread',
  'baked_potato',
  'pumpkin_pie',
  'mushroom_stew',
  'beetroot_soup',
  'rabbit_stew',
  'carrot',
  'apple',
  'melon_slice',
  'sweet_berries',
  'glow_berries',
  'beetroot',
  'cookie',
  'dried_kelp',
  'honey_bottle',
  'golden_apple',
];

const RAW_FALLBACK_PRIORITY = ['beef', 'porkchop', 'mutton', 'rabbit', 'salmon', 'cod', 'potato', 'tropical_fish'];
const EMERGENCY_FALLBACK_PRIORITY = ['rotten_flesh', 'chicken', 'chorus_fruit'];
const ALL_EDIBLE_SET = new Set([
  ...SAFE_FOOD_PRIORITY,
  ...RAW_FALLBACK_PRIORITY,
  ...EMERGENCY_FALLBACK_PRIORITY,
  'enchanted_golden_apple',
  'suspicious_stew',
  'milk_bucket',
  'poisonous_potato',
  'spider_eye',
  'pufferfish',
]);
const RAW_MEAT_FOODS = new Set(['beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon']);
const CN_FOOD_ALIASES = {
  熟鸡肉: 'cooked_chicken',
  烤鸡: 'cooked_chicken',
  烤鸡肉: 'cooked_chicken',
  熟牛肉: 'cooked_beef',
  牛排: 'cooked_beef',
  烤牛肉: 'cooked_beef',
  熟猪排: 'cooked_porkchop',
  烤猪排: 'cooked_porkchop',
  烤猪肉: 'cooked_porkchop',
  熟羊肉: 'cooked_mutton',
  烤羊肉: 'cooked_mutton',
  熟兔肉: 'cooked_rabbit',
  烤兔肉: 'cooked_rabbit',
  熟鳕鱼: 'cooked_cod',
  烤鳕鱼: 'cooked_cod',
  熟鲑鱼: 'cooked_salmon',
  烤鲑鱼: 'cooked_salmon',
  面包: 'bread',
  烤马铃薯: 'baked_potato',
  烤土豆: 'baked_potato',
  苹果: 'apple',
  金苹果: 'golden_apple',
  胡萝卜: 'carrot',
  金胡萝卜: 'golden_carrot',
  甜浆果: 'sweet_berries',
  发光浆果: 'glow_berries',
  西瓜片: 'melon_slice',
  曲奇: 'cookie',
  南瓜派: 'pumpkin_pie',
  干海带: 'dried_kelp',
  生鸡肉: 'chicken',
  生牛肉: 'beef',
  生猪肉: 'porkchop',
  生猪排: 'porkchop',
  生羊肉: 'mutton',
  生兔肉: 'rabbit',
  生鳕鱼: 'cod',
  生鲑鱼: 'salmon',
  腐肉: 'rotten_flesh',
};

function normalizeFoodFullOutcome(res, foodFallback) {
  if (res && res.ok === false && typeof res.reason === 'string' && res.reason.includes('food_full')) {
    return {
      ok: true,
      outcome: 'success',
      status: 'already_full',
      reason: 'already_full',
      food: typeof res.food === 'number' ? res.food : (foodFallback ?? 20),
    };
  }
  return null;
}

export async function run(api, params) {
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted' };
  }

  const requestedRaw = String(params?.itemName ?? '').trim().toLowerCase();
  const strippedReq = requestedRaw.includes(':')
    ? requestedRaw.slice(requestedRaw.indexOf(':') + 1)
    : requestedRaw;
  const requested = CN_FOOD_ALIASES[strippedReq] ?? strippedReq;

  const vitalsBefore = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted' };
  }
  const foodBefore =
    vitalsBefore && typeof vitalsBefore.food === 'number' && Number.isFinite(vitalsBefore.food)
      ? vitalsBefore.food
      : null;

  if (
    foodBefore !== null &&
    foodBefore >= 20 &&
    requested !== 'golden_apple' &&
    requested !== 'enchanted_golden_apple' &&
    requested !== 'honey_bottle' &&
    requested !== 'milk_bucket' &&
    requested !== 'chorus_fruit' &&
    requested !== 'potion' &&
    requested !== 'ominous_bottle' &&
    requested !== 'suspicious_stew'
  ) {
    return {
      ok: true,
      outcome: 'success',
      status: 'already_full',
      reason: 'already_full',
      food: foodBefore,
    };
  }

  const inv = typeof api.sense.inventory === 'function' ? await api.sense.inventory() : null;
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted' };
  }

  const counts = {};
  const rawFoodSet = new Set();
  const invItems = inv && inv.readable && Array.isArray(inv.items) ? inv.items : [];
  for (const it of invItems) {
    if (!it || typeof it.name !== 'string' || !(it.count > 0)) continue;
    const normRaw = it.name.trim().toLowerCase();
    const norm = normRaw.includes(':') ? normRaw.slice(normRaw.indexOf(':') + 1) : normRaw;
    if (norm === '') continue;
    counts[norm] = (counts[norm] || 0) + it.count;
    if (RAW_MEAT_FOODS.has(norm)) {
      rawFoodSet.add(norm);
    }
  }
  const rawFoodInBag = [...rawFoodSet];

  let chosenItem = '';
  if (requested !== '') {
    if ((counts[requested] || 0) <= 0) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'item_not_in_inventory',
        itemName: requested,
        rawFoodInBag,
      };
    }
    chosenItem = requested;
  } else {
    for (const candidate of SAFE_FOOD_PRIORITY) {
      if ((counts[candidate] || 0) > 0) {
        chosenItem = candidate;
        break;
      }
    }
    if (chosenItem === '' && (foodBefore === null || foodBefore < 20)) {
      for (const candidate of RAW_FALLBACK_PRIORITY) {
        if ((counts[candidate] || 0) > 0) {
          chosenItem = candidate;
          break;
        }
      }
    }
    if (chosenItem === '' && foodBefore !== null && foodBefore <= 4) {
      for (const candidate of EMERGENCY_FALLBACK_PRIORITY) {
        if (candidate === 'chorus_fruit') continue;
        if ((counts[candidate] || 0) > 0) {
          chosenItem = candidate;
          break;
        }
      }
    }
    if (chosenItem === '') {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'no_safe_food',
        rawFoodInBag,
        canEatRawDirectly: rawFoodInBag.length > 0,
      };
    }
  }

  let eatRes = await api.actions.eat({ itemName: chosenItem });
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted', itemName: chosenItem };
  }
  const fullNorm = normalizeFoodFullOutcome(eatRes, foodBefore);
  if (fullNorm !== null) return fullNorm;
  if (
    requested === '' &&
    eatRes &&
    eatRes.ok === false &&
    typeof eatRes.reason === 'string' &&
    eatRes.reason.includes('背包里没有')
  ) {
    const fallbackRes = await api.actions.eat({});
    if (api.aborted) {
      return { ok: false, outcome: 'aborted', reason: 'aborted', itemName: chosenItem };
    }
    const fallbackFull = normalizeFoodFullOutcome(fallbackRes, foodBefore);
    if (fallbackFull !== null) return fallbackFull;
    eatRes = fallbackRes;
    if (eatRes?.itemName) chosenItem = eatRes.itemName;
  }
  const eatOk = Boolean(eatRes) && eatRes.ok !== false && (!eatRes.outcome || eatRes.outcome === 'success');
  if (!eatOk) {
    return {
      ok: false,
      outcome: eatRes?.outcome || 'failure',
      reason: eatRes?.reason || 'eat_failed',
      itemName: chosenItem,
    };
  }

  const vitalsAfter = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted', itemName: chosenItem };
  }

  api.log(`主动食用 ${chosenItem}`);
  return {
    ok: true,
    outcome: 'success',
    status: 'ate',
    itemName: eatRes?.itemName || chosenItem,
    foodBefore,
    foodAfter:
      vitalsAfter && typeof vitalsAfter.food === 'number' && Number.isFinite(vitalsAfter.food)
        ? vitalsAfter.food
        : null,
    healthAfter:
      vitalsAfter && typeof vitalsAfter.health === 'number' && Number.isFinite(vitalsAfter.health)
        ? vitalsAfter.health
        : null,
  };
}
