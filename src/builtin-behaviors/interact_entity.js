export const meta = {
  name: 'interact_entity',
  description: '走近并用指定物品或空手右键交互生物或展示实体（驯狼/驯猫、切宠物坐立、喂动物繁殖、剪毛、挤奶、刷犰狳、穿狼铠、马鞍/马铠/驴箱、物品展示框放图与旋转、盔甲架穿戴、拴绳、已刻字命名牌命名；村民交易请用 trade_villager）。禁止对真人玩家使用。',
  params: {
    species: {
      type: 'string',
      default: '',
      description: '目标生物或展示实体名/中文别名（如 wolf/狼、cat/猫、horse/马、donkey/驴、item_frame/展示框、glow_item_frame/荧光展示框、armor_stand/盔甲架）',
    },
    handle: {
      type: 'string',
      default: '',
      description: '指定实体句柄 ID（可选；省略时自动就近选择匹配物种的非玩家实体）',
    },
    itemName: {
      type: 'string',
      default: '',
      description: '手中使用的物品 ID 或中文别名（如 bone/骨头、wheat/小麦、cod/生鳕鱼、shears/剪刀、bucket/桶、saddle/鞍、iron_horse_armor/铁马铠、chest/箱子、filled_map/地图、name_tag/命名牌）',
    },
    bareHand: {
      type: 'boolean',
      default: false,
      description: '是否强制空手交互（如让已驯服的狼/猫坐下或站起；默认 false）',
    },
    count: {
      type: 'number',
      default: 0,
      description: '对同一目标最多交互次数（0 表示自动：驯狼/驯猫默认连续喂到驯服上限 10 次，其余默认 1 次）',
    },
    untilTamed: {
      type: 'boolean',
      description: '是否持续交互直到目标变为已驯服（驯狼喂骨头、驯猫喂生鱼时未显式指定 count 则默认 true）',
    },
    maxTargets: {
      type: 'number',
      default: 1,
      description: '批量交互不同目标的数量上限（1–8，默认 1；喂两只牛/羊繁殖可传 2）',
    },
    maxDistance: {
      type: 'number',
      default: 16,
      description: '搜索目标生物的最大半径（格，2–32，默认 16）',
    },
  },
};

const SPECIES_ALIASES = {
  狼: 'wolf',
  灰狼: 'wolf',
  小狼: 'wolf',
  野狼: 'wolf',
  狗: 'wolf',
  猫: 'cat',
  小猫: 'cat',
  野猫: 'cat',
  豹猫: 'ocelot',
  牛: 'cow',
  奶牛: 'cow',
  哞菇: 'mooshroom',
  羊: 'sheep',
  绵羊: 'sheep',
  猪: 'pig',
  鸡: 'chicken',
  马: 'horse',
  驴: 'donkey',
  骡子: 'mule',
  羊驼: 'llama',
  流浪羊驼: 'trader_llama',
  狐狸: 'fox',
  兔: 'rabbit',
  兔子: 'rabbit',
  山羊: 'goat',
  鹦鹉: 'parrot',
  犰狳: 'armadillo',
  骆驼: 'camel',
  嗅探兽: 'sniffer',
  青蛙: 'frog',
  熊猫: 'panda',
  蜜蜂: 'bee',
  村民: 'villager',
  流浪商人: 'wandering_trader',
  美西螈: 'axolotl',
  物品展示框: 'item_frame',
  展示框: 'item_frame',
  荧光物品展示框: 'glow_item_frame',
  荧光展示框: 'glow_item_frame',
  盔甲架: 'armor_stand',
  骷髅马: 'skeleton_horse',
  僵尸马: 'zombie_horse',
  炽足兽: 'strider',
};

const ITEM_ALIASES = {
  骨头: 'bone',
  小麦: 'wheat',
  胡萝卜: 'carrot',
  马铃薯: 'potato',
  土豆: 'potato',
  甜菜根: 'beetroot',
  小麦种子: 'wheat_seeds',
  种子: 'wheat_seeds',
  南瓜种子: 'pumpkin_seeds',
  西瓜种子: 'melon_seeds',
  甜菜种子: 'beetroot_seeds',
  生鳕鱼: 'cod',
  鳕鱼: 'cod',
  生鲑鱼: 'salmon',
  鲑鱼: 'salmon',
  剪刀: 'shears',
  空桶: 'bucket',
  铁桶: 'bucket',
  桶: 'bucket',
  刷子: 'brush',
  狼铠: 'wolf_armor',
  拴绳: 'lead',
  命名牌: 'name_tag',
  甜浆果: 'sweet_berries',
  发光浆果: 'glow_berries',
  熟牛肉: 'cooked_beef',
  生牛肉: 'beef',
  熟猪肉: 'cooked_porkchop',
  生猪肉: 'porkchop',
  熟羊肉: 'cooked_mutton',
  生羊肉: 'mutton',
  熟鸡肉: 'cooked_chicken',
  生鸡肉: 'chicken',
  腐肉: 'rotten_flesh',
  鞍: 'saddle',
  地图: 'filled_map',
  箱子: 'chest',
  铁马铠: 'iron_horse_armor',
  金马铠: 'golden_horse_armor',
  钻石马铠: 'diamond_horse_armor',
  皮革马铠: 'leather_horse_armor',
};

const TERMINAL_ERRORS = new Set([
  'nametag_not_renamed',
  'cannot_interact_player',
  'hostile_target_blocked',
  'hazard_use_requires_opt_in',
  'item_not_found',
  'interact_entity_unavailable',
]);

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');

function normKey(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/^minecraft:/, '');
}

function resolveSpecies(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  if (Object.prototype.hasOwnProperty.call(SPECIES_ALIASES, s)) return SPECIES_ALIASES[s];
  return normKey(s).replace(/[\s-]+/g, '_');
}

function resolveItem(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  if (Object.prototype.hasOwnProperty.call(ITEM_ALIASES, s)) return ITEM_ALIASES[s];
  return normKey(s).replace(/[\s-]+/g, '_');
}

function entityMatches(ent, wantedHandle, wantedSpecies) {
  if (!ent || typeof ent !== 'object') return false;
  if (ent.category === 'player' || ent.bucket === 'player') return false;
  if (ent.category === 'item' || ent.bucket === 'item' || ent.bucket === 'xp_orb' || ent.bucket === 'projectile') return false;
  if (wantedHandle !== '') {
    return String(ent.handle ?? '') === wantedHandle;
  }
  if (wantedSpecies === '') return false;
  const rawName = normKey(ent.rawName ?? ent.name ?? '').replace(/[\s-]+/g, '_');
  const dispName = normKey(ent.displayName ?? '').replace(/[\s-]+/g, '_');
  return rawName === wantedSpecies || dispName === wantedSpecies || rawName.includes(wantedSpecies);
}

function dist3(a, b) {
  if (!a || !b) return Number.POSITIVE_INFINITY;
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.interactEntity !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'interact_entity_unavailable' };
  }

  const wantedHandle = String(p.handle ?? '').trim();
  const rawSpecies = [p.species, p.targetName, p.entityName, p.mob, p.animal, p.entity, p.target]
    .find((v) => typeof v === 'string' && v.trim() !== '') ?? '';
  const wantedSpecies = resolveSpecies(rawSpecies);

  const rawItem = [p.itemName, p.item, p.tool, p.food]
    .find((v) => typeof v === 'string' && v.trim() !== '') ?? '';
  const itemName = resolveItem(rawItem);
  const bareHand = p.bareHand === true || p.emptyHand === true;

  if (wantedHandle === '' && wantedSpecies === '') {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_target',
      detail: '请提供 species（如 "wolf"/"狼"、"cow"/"牛"）或 handle',
    };
  }

  const isAutoTameCombo =
    !bareHand &&
    ((wantedSpecies === 'wolf' && itemName === 'bone') ||
      ((wantedSpecies === 'cat' || wantedSpecies === 'ocelot') &&
        (itemName === 'cod' || itemName === 'salmon')));

  const rawCount = Number(p.count ?? p.times ?? p.maxAttempts ?? 0);
  const hasExplicitCount = Number.isFinite(rawCount) && rawCount > 0;
  const untilTamed =
    typeof p.untilTamed === 'boolean'
      ? p.untilTamed
      : !hasExplicitCount && isAutoTameCombo;
  const maxAttempts = hasExplicitCount
    ? clampInt(rawCount, 1, 1, 16)
    : untilTamed
      ? 10
      : 1;

  const maxTargets = wantedHandle !== '' ? 1 : clampInt(p.maxTargets, 1, 1, 8);
  const maxDistance = clampInt(p.maxDistance ?? p.radius ?? p.range, 16, 2, 32);

  const visitedHandles = new Set();
  const results = [];
  let interactedCount = 0;
  let itemsConsumed = 0;
  let tamedCount = 0;
  let lastReason = '';
  let lastDetail = '';

  for (let t = 0; t < maxTargets; t += 1) {
    if (api.aborted) {
      return {
        ok: false,
        outcome: 'aborted',
        reason: 'aborted',
        interactedCount,
        itemsConsumed,
        tamedCount,
        results,
      };
    }

    const obs = await api.sense.observe({ radius: maxDistance });
    const list = Array.isArray(obs?.entities) ? obs.entities : [];
    const candidates = list.filter((e) => {
      const h = String(e?.handle ?? '');
      if (!h || visitedHandles.has(h)) return false;
      return entityMatches(e, wantedHandle, wantedSpecies);
    });

    if (candidates.length === 0) {
      if (t === 0) {
        lastReason = 'entity_not_found';
        lastDetail = `附近 ${maxDistance} 格内未找到目标生物（${wantedHandle || wantedSpecies}）`;
      }
      break;
    }

    candidates.sort((a, b) => {
      if (untilTamed) {
        const at = a.tamed === true ? 1 : 0;
        const bt = b.tamed === true ? 1 : 0;
        if (at !== bt) return at - bt;
      }
      const ad = Number.isFinite(Number(a.distance)) ? Number(a.distance) : Number.POSITIVE_INFINITY;
      const bd = Number.isFinite(Number(b.distance)) ? Number(b.distance) : Number.POSITIVE_INFINITY;
      return ad - bd;
    });

    const target = candidates[0];
    const targetHandle = String(target.handle);
    visitedHandles.add(targetHandle);

    let targetPos = target.position || null;
    let targetInteracted = 0;
    let targetConsumed = 0;
    let targetTamed = target.tamed === true;
    let targetSitting = target.sitting === true;
    let targetCustomName = target.customName ?? null;
    let targetNewlyTamed = false;
    let targetErrorReason = '';
    let targetErrorDetail = '';

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (api.aborted) {
        return {
          ok: false,
          outcome: 'aborted',
          reason: 'aborted',
          interactedCount,
          itemsConsumed,
          tamedCount,
          results,
        };
      }

      const vNow = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      const selfPos = vNow?.position || null;
      if (attempt > 0 || !targetPos) {
        const reObs = await api.sense.observe({ radius: Math.max(8, Math.min(maxDistance, 24)) });
        const reList = Array.isArray(reObs?.entities) ? reObs.entities : [];
        const fresh = reList.find((e) => String(e?.handle ?? '') === targetHandle);
        if (fresh?.position) targetPos = fresh.position;
      }

      const d = dist3(selfPos, targetPos);
      if (targetPos && d > (attempt === 0 ? 3.2 : 3.5) && typeof api.actions.moveNear === 'function') {
        const allowExplicitGates = p.allowFenceGates === true;
        let mv = await api.actions.moveNear({
          position: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
          distance: 2.2,
          ...(allowExplicitGates ? { allowFenceGates: true } : {}),
          timeoutMs: 7000,
        });
        if (
          !isOk(mv) &&
          !api.aborted &&
          p.allowFenceGates !== false &&
          !allowExplicitGates &&
          (mv?.reason === 'fence_gate_blocked' || mv?.reason === 'no_path')
        ) {
          mv = await api.actions.moveNear({
            position: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
            distance: 2.2,
            allowFenceGates: true,
            timeoutMs: 7000,
          });
        }
        if (api.aborted) {
          return {
            ok: false,
            outcome: 'aborted',
            reason: 'aborted',
            interactedCount,
            itemsConsumed,
            tamedCount,
            results,
          };
        }
        if (!isOk(mv)) {
          targetErrorReason = mv?.reason || 'move_failed';
          targetErrorDetail = typeof mv?.detail === 'string' ? mv.detail : '';
          break;
        }
      }

      const res = await api.actions.interactEntity({
        handle: targetHandle,
        ...(wantedSpecies ? { species: wantedSpecies } : {}),
        ...(bareHand ? { bareHand: true } : itemName ? { itemName } : {}),
      });
      if (api.aborted) {
        return {
          ok: false,
          outcome: 'aborted',
          reason: 'aborted',
          interactedCount,
          itemsConsumed,
          tamedCount,
          results,
        };
      }

      if (!isOk(res)) {
        targetErrorReason = res?.reason || 'interact_entity_failed';
        targetErrorDetail = typeof res?.detail === 'string' ? res.detail : '';
        lastReason = targetErrorReason;
        lastDetail = targetErrorDetail;
        if (TERMINAL_ERRORS.has(targetErrorReason)) {
          return {
            ok: false,
            outcome: 'failure',
            status: targetErrorReason,
            reason: targetErrorReason,
            ...(targetErrorDetail ? { detail: targetErrorDetail } : {}),
            interactedCount,
            itemsConsumed,
            tamedCount,
            results,
          };
        }
        break;
      }

      targetInteracted += 1;
      interactedCount += 1;
      const consumed = Number.isFinite(Number(res.itemConsumed)) ? Math.max(0, Number(res.itemConsumed)) : 0;
      targetConsumed += consumed;
      itemsConsumed += consumed;
      if (res.tamedAfter === true) targetTamed = true;
      if (typeof res.sittingAfter === 'boolean') targetSitting = res.sittingAfter;
      if (res.customNameAfter) targetCustomName = res.customNameAfter;
      if (res.newlyTamed === true) {
        targetNewlyTamed = true;
        tamedCount += 1;
        break;
      }
      if (untilTamed && res.tamedAfter === true) {
        break;
      }

      if (attempt + 1 < maxAttempts) {
        const keptGoing = await api.sleep(240);
        if (!keptGoing || api.aborted) {
          return {
            ok: false,
            outcome: 'aborted',
            reason: 'aborted',
            interactedCount,
            itemsConsumed,
            tamedCount,
            results,
          };
        }
      }
    }

    if (targetErrorReason && targetInteracted === 0) {
      lastReason = targetErrorReason;
      lastDetail = targetErrorDetail;
    }

    results.push({
      handle: targetHandle,
      entityName: target.rawName || target.name || wantedSpecies || 'entity',
      attempts: targetInteracted,
      itemsConsumed: targetConsumed,
      tamed: targetTamed,
      newlyTamed: targetNewlyTamed,
      sitting: targetSitting,
      ...(targetCustomName ? { customName: targetCustomName } : {}),
      ...(targetErrorReason ? { errorReason: targetErrorReason } : {}),
    });
  }

  const ok = interactedCount > 0 && (!untilTamed || tamedCount > 0 || results.some((r) => r.tamed));
  let status = 'interacted';
  if (interactedCount === 0) status = lastReason || 'entity_not_found';
  else if (tamedCount > 0) status = 'tamed';
  else if (untilTamed && !results.some((r) => r.tamed)) status = 'not_tamed_yet';

  return {
    ok,
    outcome: ok ? 'success' : 'failure',
    status,
    interactedCount,
    itemsConsumed,
    tamedCount,
    results,
    ...(ok ? {} : {
      reason: lastReason || (untilTamed && interactedCount > 0 ? 'not_tamed_yet' : 'interact_entity_failed'),
      ...(lastDetail ? { detail: lastDetail } : {}),
    }),
  };
}
