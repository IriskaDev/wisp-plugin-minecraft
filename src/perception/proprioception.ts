/**
 * 本体物理感知（Proprioception）：
 *   - 真实所处介质（干地 / 浅水 / 深水游泳 / 水下潜水 / 岩浆 / 攀爬 / 悬空）；
 *   - 脚下与所踩方块（兼容半高方块、方块边缘四角支点、含水与气泡柱）、危害状态（着火/冻伤/蛛网/浆果/窒息/头顶塌方）；
 *   - 药水状态效果（真实 `bot.entity.effects` + `bot.registry.effects` 解析、减益优先、等级与时长）、氧气（优先 `metadata[1]`）、
 *     MC 1.18+ 光照、面朝、群系（含末地子群系/苍白花园）、天气、经验、饱和度、全件护甲（含金甲与低耐久）、副手、骑乘、睡眠与重生点；
 *   - 面向 `mc-world-view` 的文本严禁出现 `X/20` 分数与未本地化下划线英文 ID。
 */

import type { BotLike, McEnvironmentExtras } from '../connection/bot-session.js';
import {
  isBlockWaterlogged,
  isClimbableBlockName,
  isFallingBlockName,
  isOpaqueVisualOccluder,
  isSubBlockHeightName,
  isWalkHazardBlock,
  parseBoolBlockProp,
  readRawBlockProps,
} from '../primitives/block-meta.js';
import type { BodyVitals } from '../primitives/types.js';
import { readLightLevelAt, type LightLevelSnapshot, type McBotLike } from '../primitives/world.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';
import {
  formatBlockReadableCn,
  formatCompassBearingCn,
  isAirBlockName,
  isLavaBlockName,
  isWaterBlockName,
  safeReadBlockAt,
} from './local-geometry.js';
import { formatMcReadableName } from './narrative.js';

export type BodyMedium =
  | 'dry_land'
  | 'shallow_water'
  | 'deep_water'
  | 'underwater'
  | 'lava'
  | 'climbing'
  | 'airborne'
  | 'unknown';

export interface ProprioceptionSnapshot {
  readonly known: boolean;
  readonly medium: BodyMedium;
  readonly mediumLabelCn: string;
  readonly footBlock: string | null;
  readonly belowBlock: string | null;
  readonly waterDepth: number;
  readonly oxygenLevel: number | null;
  readonly light: LightLevelSnapshot;
  readonly facingBearingCn: string | null;
  readonly biome: string | null;
  readonly biomeLabelCn: string | null;
  readonly weather: 'clear' | 'rain' | 'thunder';
  readonly experienceLevel: number | null;
  readonly activeEffects: readonly string[];
  readonly armorSummaryCn: string | null;
  readonly hazards?: readonly string[];
  readonly onFire?: boolean;
  readonly frozenTicks?: number | null;
  readonly isInWeb?: boolean;
  readonly suffocating?: boolean;
  readonly overheadFallingRisk?: string | null;
  readonly waterlogged?: boolean;
  readonly bubbleDrag?: 'up' | 'down' | null;
  readonly foodSaturation?: number | null;
  readonly armorValue?: number | null;
  readonly armorLowDurability?: boolean;
  readonly wearingGoldArmor?: boolean;
  readonly offHandSummaryCn?: string | null;
  readonly vehicleLabelCn?: string | null;
  readonly isSleeping?: boolean;
  readonly spawnPointDistance?: number | null;
  readonly fallingFast?: boolean;
  readonly inventoryFull?: boolean;
  readonly dimension?: string | null;
}

const BIOME_LABEL_CN: Readonly<Record<string, string>> = {
  ocean: '海洋',
  deep_ocean: '深海',
  frozen_ocean: '冻洋',
  deep_frozen_ocean: '冰冻深海',
  cold_ocean: '冷水海洋',
  deep_cold_ocean: '冷水深海',
  lukewarm_ocean: '温水海洋',
  deep_lukewarm_ocean: '温水深海',
  warm_ocean: '暖水海洋',
  river: '河流',
  frozen_river: '冻河',
  beach: '沙滩',
  snowy_beach: '积雪沙滩',
  stony_shore: '石岸',
  plains: '平原',
  sunflower_plains: '向日葵平原',
  snowy_plains: '雪原',
  ice_spikes: '冰刺平原',
  desert: '沙漠',
  swamp: '沼泽',
  mangrove_swamp: '红树林沼泽',
  forest: '森林',
  flower_forest: '繁花森林',
  birch_forest: '桦木森林',
  old_growth_birch_forest: '原始桦木森林',
  dark_forest: '黑森林',
  pale_garden: '苍白花园',
  taiga: '针叶林',
  snowy_taiga: '积雪针叶林',
  old_growth_pine_taiga: '原始松木针叶林',
  old_growth_spruce_taiga: '原始云杉针叶林',
  savanna: '热带草原',
  savanna_plateau: '热带高原',
  jungle: '丛林',
  sparse_jungle: '稀疏丛林',
  bamboo_jungle: '竹林',
  meadow: '草甸',
  cherry_grove: '樱花树林',
  grove: '雪林',
  snowy_slopes: '积雪山坡',
  jagged_peaks: '尖峭山峰',
  frozen_peaks: '冰封山峰',
  stony_peaks: '裸岩山峰',
  windswept_hills: '风袭丘陵',
  windswept_forest: '风袭森林',
  windswept_gravelly_hills: '风袭沙砾丘陵',
  badlands: '恶地',
  mushroom_fields: '蘑菇岛',
  dripstone_caves: '溶洞',
  lush_caves: '繁茂洞穴',
  deep_dark: '深暗之域',
  nether_wastes: '下界荒地',
  crimson_forest: '绯红森林',
  warped_forest: '诡异森林',
  soul_sand_valley: '灵魂沙峡谷',
  basalt_deltas: '玄武岩三角洲',
  the_end: '末地',
  end_highlands: '末地高地',
  end_midlands: '末地内陆',
  small_end_islands: '末地小型岛屿',
  end_barrens: '末地荒地',
};

/** MC 1.21.1 状态效果数字 ID 标准兜底映射（`bot.registry.effects` 缺失时使用）。 */
const MC_EFFECT_ID_FALLBACK: Readonly<Record<number, string>> = {
  0: 'speed',
  1: 'slowness',
  2: 'haste',
  3: 'mining_fatigue',
  4: 'strength',
  5: 'instant_health',
  6: 'instant_damage',
  7: 'jump_boost',
  8: 'nausea',
  9: 'regeneration',
  10: 'resistance',
  11: 'fire_resistance',
  12: 'water_breathing',
  13: 'invisibility',
  14: 'blindness',
  15: 'night_vision',
  16: 'hunger',
  17: 'weakness',
  18: 'poison',
  19: 'wither',
  20: 'health_boost',
  21: 'absorption',
  22: 'saturation',
  23: 'glowing',
  24: 'levitation',
  25: 'luck',
  26: 'unluck',
  27: 'slow_falling',
  28: 'conduit_power',
  29: 'dolphins_grace',
  30: 'bad_omen',
  31: 'hero_of_the_village',
  32: 'darkness',
  33: 'trial_omen',
  34: 'raid_omen',
  35: 'wind_charged',
  36: 'weaving',
  37: 'oozing',
  38: 'infested',
};

const EFFECT_LABEL_CN: Readonly<Record<string, string>> = {
  speed: '迅捷',
  slowness: '缓慢',
  haste: '急迫',
  mining_fatigue: '挖掘疲劳',
  strength: '力量',
  instant_health: '瞬间治疗',
  instant_damage: '瞬间伤害',
  jump_boost: '跳跃提升',
  nausea: '反胃',
  regeneration: '生命恢复',
  resistance: '抗性提升',
  fire_resistance: '防火',
  water_breathing: '水下呼吸',
  invisibility: '隐身',
  blindness: '失明',
  night_vision: '夜视',
  hunger: '饥饿',
  weakness: '虚弱',
  poison: '中毒',
  wither: '凋零',
  health_boost: '生命提升',
  absorption: '伤害吸收',
  saturation: '饱和',
  glowing: '发光',
  levitation: '漂浮',
  luck: '幸运',
  unluck: '霉运',
  slow_falling: '缓降',
  conduit_power: '潮涌能量',
  dolphins_grace: '海豚的恩惠',
  bad_omen: '不祥之兆',
  hero_of_the_village: '村庄英雄',
  darkness: '黑暗',
  trial_omen: '试炼之兆',
  raid_omen: '袭击之兆',
  wind_charged: '蓄风',
  weaving: '盘丝',
  oozing: '渗浆',
  infested: '虫蚀',
};

const EFFECT_DANGER_PRIORITY: Readonly<Record<string, number>> = {
  wither: 100,
  poison: 95,
  mining_fatigue: 90,
  darkness: 88,
  blindness: 85,
  hunger: 80,
  weakness: 75,
  slowness: 70,
  levitation: 65,
  raid_omen: 62,
  bad_omen: 60,
  trial_omen: 58,
  nausea: 55,
  unluck: 50,
  infested: 48,
  fire_resistance: 28,
  water_breathing: 26,
  night_vision: 22,
  regeneration: 20,
  resistance: 18,
};

const ARMOR_POINTS_TABLE: Readonly<Record<string, number>> = {
  leather_helmet: 1,
  leather_chestplate: 3,
  leather_leggings: 2,
  leather_boots: 1,
  golden_helmet: 2,
  golden_chestplate: 5,
  golden_leggings: 3,
  golden_boots: 1,
  chainmail_helmet: 2,
  chainmail_chestplate: 5,
  chainmail_leggings: 4,
  chainmail_boots: 1,
  iron_helmet: 2,
  iron_chestplate: 6,
  iron_leggings: 5,
  iron_boots: 2,
  diamond_helmet: 3,
  diamond_chestplate: 8,
  diamond_leggings: 6,
  diamond_boots: 3,
  netherite_helmet: 3,
  netherite_chestplate: 8,
  netherite_leggings: 6,
  netherite_boots: 3,
  turtle_helmet: 2,
};

const VEHICLE_LABEL_CN: Readonly<Record<string, string>> = {
  boat: '小船',
  chest_boat: '运输船',
  minecart: '矿车',
  chest_minecart: '运输矿车',
  furnace_minecart: '动力矿车',
  hopper_minecart: '漏斗矿车',
  tnt_minecart: 'TNT矿车',
  horse: '马',
  donkey: '驴',
  mule: '骡',
  camel: '骆驼',
  llama: '羊驼',
  trader_llama: '行商羊驼',
  pig: '猪',
  strider: '炽足兽',
};

export function formatBiomeReadableCn(rawBiome: string | null | undefined): string | null {
  if (typeof rawBiome !== 'string' || rawBiome.trim() === '') return null;
  const norm = normalizeMcBlockName(rawBiome);
  if (norm === '') return null;
  const hit = BIOME_LABEL_CN[norm];
  if (hit !== undefined) return hit;
  if (norm.includes('end_')) return '末地外岛';
  if (norm.includes('ocean')) return '海洋';
  if (norm.includes('forest') || norm.includes('taiga') || norm.includes('jungle')) return '林地';
  if (norm.includes('beach') || norm.includes('shore')) return '海岸沙滩';
  if (norm.includes('desert') || norm.includes('badlands')) return '沙地旱区';
  if (norm.includes('plains') || norm.includes('meadow') || norm.includes('savanna')) return '平原草地';
  if (norm.includes('peaks') || norm.includes('hills') || norm.includes('mountain')) return '山地';
  if (norm.includes('snow') || norm.includes('ice') || norm.includes('frozen')) return '冰雪地带';
  if (norm.includes('cave')) return '洞穴';
  const fallback = formatMcReadableName(norm, 'auto');
  return /[a-z0-9]+_[a-z0-9_]+/.test(fallback) ? '野外区域' : fallback;
}

function readEntityMetadataValue(bot: BotLike | McBotLike | null | undefined, index: number): unknown {
  if (bot === null || bot === undefined || !bot.entity) return undefined;
  const meta = Reflect.get(bot.entity as object, 'metadata');
  if (Array.isArray(meta)) return meta[index];
  if (meta !== null && meta !== undefined && typeof meta === 'object') {
    return Reflect.get(meta as object, String(index));
  }
  return undefined;
}

function readOxygenLevel(bot: BotLike | McBotLike | null | undefined): number | null {
  if (bot === null || bot === undefined) return null;
  // Mineflayer 4.39.0 中任意实体的 air_supply 包都会覆写 bot.oxygenLevel，优先读取 bot.entity.metadata[1]
  const metaAir = readEntityMetadataValue(bot, 1);
  if (typeof metaAir === 'number' && Number.isFinite(metaAir) && metaAir >= 0) {
    return Math.max(0, Math.min(20, Math.round(metaAir / 15)));
  }
  const rawEntOxy = bot.entity ? Reflect.get(bot.entity as object, 'oxygenLevel') : undefined;
  if (typeof rawEntOxy === 'number' && Number.isFinite(rawEntOxy)) {
    return Math.max(0, Math.min(20, Math.round(rawEntOxy)));
  }
  const rawMeta = bot.entity ? Reflect.get(bot.entity as object, 'metadata') : undefined;
  const hasRealEntityMetadata =
    (Array.isArray(rawMeta) && rawMeta.length > 0) ||
    (rawMeta !== null &&
      rawMeta !== undefined &&
      typeof rawMeta === 'object' &&
      Object.keys(rawMeta as object).length > 0);
  const entInWater = bot.entity ? Reflect.get(bot.entity as object, 'isInWater') === true : false;
  if (hasRealEntityMetadata && !entInWater) {
    // 陆地且服务端未发送 metadata[1] 说明氧气满值(300)，严禁回退到被其他生物污染的 bot.oxygenLevel
    return 20;
  }
  const rawBotOxy = Reflect.get(bot as object, 'oxygenLevel');
  if (typeof rawBotOxy === 'number' && Number.isFinite(rawBotOxy)) {
    return Math.max(0, Math.min(20, Math.round(rawBotOxy)));
  }
  return null;
}

function readSelfEyeHeight(bot: BotLike | McBotLike | null | undefined, isSleeping: boolean): number {
  if (isSleeping) return 0.20;
  const pose = readEntityMetadataValue(bot, 6);
  if (pose === 2) return 0.20;
  const ent = bot?.entity;
  const entRec = ent ? (ent as unknown as Record<string, unknown>) : null;
  if (
    pose === 1 ||
    pose === 3 ||
    pose === 4 ||
    entRec?.['swimming'] === true ||
    entRec?.['elytraFlying'] === true ||
    entRec?.['isGliding'] === true
  ) {
    return 0.40;
  }
  if (
    pose === 5 ||
    entRec?.['crouching'] === true ||
    entRec?.['sneaking'] === true ||
    entRec?.['isSneaking'] === true
  ) {
    return 1.27;
  }
  return 1.62;
}

function readExperienceLevel(bot: BotLike | McBotLike | null | undefined): number | null {
  if (bot === null || bot === undefined) return null;
  const exp = Reflect.get(bot as object, 'experience');
  if (exp === null || exp === undefined || typeof exp !== 'object') return null;
  const lvl = Reflect.get(exp as object, 'level');
  return typeof lvl === 'number' && Number.isFinite(lvl) && lvl >= 0 ? Math.floor(lvl) : null;
}

function normalizeEffectKey(rawName: string): string {
  return rawName
    .trim()
    .replace(/^minecraft:/i, '')
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase();
}

function formatEffectAmplifierRoman(amplifier: number): string {
  if (amplifier <= 0) return '';
  const level = amplifier + 1;
  const romans: Readonly<Record<number, string>> = {
    2: 'II',
    3: 'III',
    4: 'IV',
    5: 'V',
  };
  return romans[level] ? ` ${romans[level]}` : ` ${level}级`;
}

function readActiveEffectLabels(bot: BotLike | McBotLike | null | undefined): readonly string[] {
  if (bot === null || bot === undefined) return [];
  const entEffects = bot.entity ? Reflect.get(bot.entity as object, 'effects') : undefined;
  const botEffects = Reflect.get(bot as object, 'effects');
  const raw =
    entEffects !== null &&
    entEffects !== undefined &&
    typeof entEffects === 'object' &&
    Object.keys(entEffects as object).length > 0
      ? entEffects
      : botEffects !== null && botEffects !== undefined && typeof botEffects === 'object'
        ? botEffects
        : null;
  if (raw === null) return [];

  const regObj = Reflect.get(bot as object, 'registry');
  const regEffects =
    regObj !== null && regObj !== undefined && typeof regObj === 'object'
      ? Reflect.get(regObj as object, 'effects')
      : undefined;

  const entries: { readonly key: string; readonly label: string; readonly priority: number }[] = [];
  const seenKeys = new Set<string>();

  for (const [mapKey, val] of Object.entries(raw as object)) {
    if (val === null || val === undefined || typeof val !== 'object') continue;
    const valObj = val as Record<string, unknown>;
    const rawId =
      typeof valObj['id'] === 'number' && Number.isFinite(valObj['id'])
        ? Math.floor(valObj['id'])
        : /^\d+$/.test(mapKey)
          ? Number(mapKey)
          : null;

    let nameRaw: unknown = valObj['name'] ?? valObj['displayName'];
    if (
      (typeof nameRaw !== 'string' || nameRaw.trim() === '') &&
      rawId !== null &&
      regEffects !== null &&
      regEffects !== undefined &&
      typeof regEffects === 'object'
    ) {
      const regEntry = Reflect.get(regEffects as object, String(rawId));
      if (regEntry !== null && regEntry !== undefined && typeof regEntry === 'object') {
        const regRec = regEntry as Record<string, unknown>;
        nameRaw = regRec['name'] ?? regRec['displayName'];
      }
    }
    if ((typeof nameRaw !== 'string' || nameRaw.trim() === '') && rawId !== null) {
      nameRaw = MC_EFFECT_ID_FALLBACK[rawId];
    }
    if (typeof nameRaw !== 'string' || nameRaw.trim() === '') continue;

    const effKey = normalizeEffectKey(nameRaw);
    if (effKey === '' || seenKeys.has(effKey)) continue;
    seenKeys.add(effKey);

    const cn = EFFECT_LABEL_CN[effKey] ?? formatMcReadableName(effKey, 'auto');
    if (/[a-z]+_[a-z]+/.test(cn)) continue;

    const ampRaw = valObj['amplifier'];
    const amp = typeof ampRaw === 'number' && Number.isFinite(ampRaw) && ampRaw >= 0 ? Math.floor(ampRaw) : 0;
    const durRaw = valObj['duration'];
    const durTicks = typeof durRaw === 'number' && Number.isFinite(durRaw) ? Math.floor(durRaw) : null;
    const ampSuffix = formatEffectAmplifierRoman(amp);
    const durSuffix =
      durTicks !== null && durTicks > 0 && durTicks < 12_000
        ? `(${Math.max(1, Math.round(durTicks / 20))}秒)`
        : '';

    entries.push({
      key: effKey,
      label: `${cn}${ampSuffix}${durSuffix}`,
      priority: EFFECT_DANGER_PRIORITY[effKey] ?? 10,
    });
  }

  entries.sort((a, b) => b.priority - a.priority);
  return entries.slice(0, 4).map((e) => e.label);
}

interface ArmorDetailsResult {
  readonly summaryCn: string | null;
  readonly armorValue: number | null;
  readonly lowDurability: boolean;
  readonly wearingGoldArmor: boolean;
}

function isLowItemDurability(itemObj: Record<string, unknown>): boolean {
  const maxD = typeof itemObj['maxDurability'] === 'number' ? itemObj['maxDurability'] : null;
  const used = typeof itemObj['durabilityUsed'] === 'number' ? itemObj['durabilityUsed'] : null;
  if (maxD === null || maxD <= 0 || used === null || used < 0) return false;
  const rem = Math.max(0, maxD - used);
  return rem <= 15 || rem / maxD <= 0.15;
}

function readArmorDetails(bot: BotLike | McBotLike | null | undefined): ArmorDetailsResult {
  if (bot === null || bot === undefined) {
    return { summaryCn: null, armorValue: null, lowDurability: false, wearingGoldArmor: false };
  }
  const entEq = bot.entity ? Reflect.get(bot.entity as object, 'equipment') : undefined;
  const invObj = Reflect.get(bot as object, 'inventory');
  const invSlots = invObj && typeof invObj === 'object' ? Reflect.get(invObj as object, 'slots') : undefined;
  const equipment = Array.isArray(entEq) ? entEq : null;
  const slots = Array.isArray(invSlots) ? invSlots : null;

  // Mineflayer equipment[2..5] = [feet, legs, torso, head]；inventory.slots[5..8] = [head, torso, legs, feet]
  // 统一重排为 [头盔, 胸甲/鞘翅, 护腿, 靴子] 便于展示全部穿戴部件
  const orderedCandidates: unknown[] =
    equipment !== null
      ? [equipment[5], equipment[4], equipment[3], equipment[2]]
      : slots !== null
        ? [slots[5], slots[6], slots[7], slots[8]]
        : [];

  const armorNames: string[] = [];
  let armorPoints = 0;
  let lowDurability = false;
  let wearingGoldArmor = false;

  for (const item of orderedCandidates) {
    if (item === null || item === undefined || typeof item !== 'object') continue;
    const itemRec = item as Record<string, unknown>;
    const nameRaw = itemRec['name'];
    if (typeof nameRaw !== 'string' || nameRaw.trim() === '') continue;
    const norm = normalizeMcBlockName(nameRaw);
    armorNames.push(formatMcReadableName(norm, 'item'));
    armorPoints += ARMOR_POINTS_TABLE[norm] ?? 0;
    if (norm.startsWith('golden_')) wearingGoldArmor = true;
    if (isLowItemDurability(itemRec)) lowDurability = true;
  }

  if (armorNames.length === 0) {
    return { summaryCn: null, armorValue: null, lowDurability: false, wearingGoldArmor: false };
  }
  const lowTag = lowDurability ? '·护甲快坏' : '';
  return {
    summaryCn: `${armorNames.length}件护甲(${armorNames.join('、')}${lowTag})`,
    armorValue: armorPoints > 0 ? armorPoints : null,
    lowDurability,
    wearingGoldArmor,
  };
}

function readOffHandSummary(bot: BotLike | McBotLike | null | undefined): string | null {
  if (bot === null || bot === undefined) return null;
  const entEq = bot.entity ? Reflect.get(bot.entity as object, 'equipment') : undefined;
  const invObj = Reflect.get(bot as object, 'inventory');
  const invSlots = invObj && typeof invObj === 'object' ? Reflect.get(invObj as object, 'slots') : undefined;
  const rawOff =
    Array.isArray(entEq) && entEq[1] !== undefined && entEq[1] !== null
      ? entEq[1]
      : Array.isArray(invSlots) && invSlots[45] !== undefined && invSlots[45] !== null
        ? invSlots[45]
        : null;
  if (rawOff === null || typeof rawOff !== 'object') return null;
  const rec = rawOff as Record<string, unknown>;
  const nameRaw = rec['name'];
  if (typeof nameRaw !== 'string' || nameRaw.trim() === '') return null;
  const norm = normalizeMcBlockName(nameRaw);
  const label = formatMcReadableName(norm, 'item');
  const count = typeof rec['count'] === 'number' && Number.isFinite(rec['count']) && rec['count'] > 1
    ? `×${Math.floor(rec['count'])}`
    : '';
  const lowTag = isLowItemDurability(rec) ? '(快坏)' : '';
  return `副手：${label}${count}${lowTag}`;
}

function readVehicleLabel(bot: BotLike | McBotLike | null | undefined): string | null {
  if (bot === null || bot === undefined) return null;
  const botVeh = Reflect.get(bot as object, 'vehicle');
  const entVeh = bot.entity ? Reflect.get(bot.entity as object, 'vehicle') : undefined;
  const veh = botVeh && typeof botVeh === 'object' ? botVeh : entVeh && typeof entVeh === 'object' ? entVeh : null;
  if (veh === null) return null;
  // 空间与存活一致性校验：防止上游未清 bot.vehicle 时误报“坐在 30 格外的小船上”
  const vehIdRaw = Reflect.get(veh as object, 'id');
  const vehId = typeof vehIdRaw === 'number' && Number.isFinite(vehIdRaw) ? Math.trunc(vehIdRaw) : null;
  const entities = Reflect.get(bot as object, 'entities') as Record<string, unknown> | undefined;
  if (vehId !== null && entities && typeof entities === 'object' && Object.keys(entities).length > 0 && !Object.hasOwn(entities, String(vehId))) {
    return null;
  }
  const selfPos = bot.entity?.position;
  const vehPos = Reflect.get(veh as object, 'position') as { x?: unknown; y?: unknown; z?: unknown } | undefined;
  if (
    selfPos &&
    vehPos &&
    typeof vehPos.x === 'number' &&
    typeof vehPos.y === 'number' &&
    typeof vehPos.z === 'number' &&
    Math.hypot(selfPos.x - vehPos.x, selfPos.y - vehPos.y, selfPos.z - vehPos.z) > 4.2
  ) {
    return null;
  }
  const rawName = Reflect.get(veh as object, 'name') ?? Reflect.get(veh as object, 'displayName');
  if (typeof rawName !== 'string' || rawName.trim() === '') return '载具';
  const norm = normalizeMcBlockName(rawName.replace(/\s+/g, '_'));
  return VEHICLE_LABEL_CN[norm] ?? formatMcReadableName(norm, 'entity');
}

function readEdgeCornerBelowSample(
  bot: BotLike | McBotLike,
  pos: { readonly x: number; readonly y: number; readonly z: number },
  fy: number,
) {
  const offsets: readonly (readonly [number, number])[] = [
    [-0.28, -0.28],
    [0.28, -0.28],
    [-0.28, 0.28],
    [0.28, 0.28],
  ];
  for (const [ox, oz] of offsets) {
    const cx = Math.floor(pos.x + ox);
    const cz = Math.floor(pos.z + oz);
    const sample = safeReadBlockAt(bot, { x: cx, y: fy - 1, z: cz }, { includeBiome: false });
    if (
      sample !== null &&
      !isAirBlockName(sample.name) &&
      !isWaterBlockName(sample.name) &&
      !isLavaBlockName(sample.name) &&
      sample.boundingBox !== 'empty'
    ) {
      return sample;
    }
  }
  return null;
}

/** 采样身体本体状态与所处微环境。 */
export function sampleProprioception(
  bot: BotLike | McBotLike | null | undefined,
  vitals: BodyVitals,
  extras?: McEnvironmentExtras | null,
): ProprioceptionSnapshot {
  const isRainingNow = extras?.isRaining === true;
  const weather: 'clear' | 'rain' | 'thunder' =
    isRainingNow && typeof extras?.thunderState === 'number' && extras.thunderState > 0
      ? 'thunder'
      : isRainingNow
        ? 'rain'
        : 'clear';
  const oxygenLevel = readOxygenLevel(bot);
  const experienceLevel = readExperienceLevel(bot);
  const activeEffects = readActiveEffectLabels(bot);
  const armorDetails = readArmorDetails(bot);
  const offHandSummaryCn = readOffHandSummary(bot);
  const vehicleLabelCn = readVehicleLabel(bot);
  const isSleeping = extras?.isSleeping === true;
  const dimension = extras?.dimension ?? null;

  const rawSat = bot ? Reflect.get(bot as object, 'foodSaturation') : undefined;
  const foodSaturation =
    typeof rawSat === 'number' && Number.isFinite(rawSat) ? Math.round(rawSat * 10) / 10 : null;

  const yaw = bot?.entity ? Reflect.get(bot.entity as object, 'yaw') : undefined;
  const facingBearingCn =
    typeof yaw === 'number' && Number.isFinite(yaw)
      ? formatCompassBearingCn(-Math.sin(yaw), -Math.cos(yaw))
      : null;

  const flagsMeta0 = readEntityMetadataValue(bot, 0);
  const onFire = typeof flagsMeta0 === 'number' && Number.isFinite(flagsMeta0) ? (flagsMeta0 & 0x01) !== 0 : false;
  const frozenMeta7 = readEntityMetadataValue(bot, 7);
  const frozenTicks =
    typeof frozenMeta7 === 'number' && Number.isFinite(frozenMeta7) && frozenMeta7 > 0
      ? Math.floor(frozenMeta7)
      : null;
  const isInWeb = bot?.entity ? Reflect.get(bot.entity as object, 'isInWeb') === true : false;
  const velObj = bot?.entity ? Reflect.get(bot.entity as object, 'velocity') : undefined;
  const velY =
    velObj !== null && velObj !== undefined && typeof velObj === 'object'
      ? Reflect.get(velObj as object, 'y')
      : undefined;
  const fallingFast = typeof velY === 'number' && Number.isFinite(velY) && velY <= -0.55;
  let inventoryFull = false;
  const invObj = bot ? Reflect.get(bot as object, 'inventory') : undefined;
  if (invObj !== null && invObj !== undefined && typeof invObj === 'object') {
    const emptyFn = Reflect.get(invObj as object, 'emptySlotCount');
    if (typeof emptyFn === 'function') {
      try {
        const ec = (emptyFn as () => unknown).call(invObj);
        if (typeof ec === 'number' && Number.isFinite(ec) && ec <= 0) {
          inventoryFull = true;
        }
      } catch {
        /* ignore */
      }
    } else {
      const invSlots = Reflect.get(invObj as object, 'slots');
      if (Array.isArray(invSlots) && invSlots.length >= 45) {
        let allOccupied = true;
        for (let si = 9; si <= 44; si += 1) {
          if (invSlots[si] === null || invSlots[si] === undefined) {
            allOccupied = false;
            break;
          }
        }
        if (allOccupied) inventoryFull = true;
      }
    }
  }

  const pos = vitals.position;
  let spawnPointDistance: number | null = null;
  const rawSpawn = bot ? Reflect.get(bot as object, 'spawnPoint') : undefined;
  if (
    pos !== null &&
    rawSpawn !== null &&
    rawSpawn !== undefined &&
    typeof rawSpawn === 'object'
  ) {
    const sp = rawSpawn as Record<string, unknown>;
    if (
      typeof sp['x'] === 'number' &&
      typeof sp['y'] === 'number' &&
      typeof sp['z'] === 'number' &&
      Number.isFinite(sp['x']) &&
      Number.isFinite(sp['y']) &&
      Number.isFinite(sp['z'])
    ) {
      spawnPointDistance = Math.round(
        Math.hypot(sp['x'] - pos.x, sp['y'] - pos.y, sp['z'] - pos.z),
      );
    }
  }

  if (
    bot === null ||
    bot === undefined ||
    pos === null ||
    typeof Reflect.get(bot as object, 'blockAt') !== 'function'
  ) {
    return {
      known: false,
      medium: 'unknown',
      mediumLabelCn: '未知',
      footBlock: null,
      belowBlock: null,
      waterDepth: 0,
      oxygenLevel,
      light: readLightLevelAt(bot as unknown as McBotLike | null | undefined, pos),
      facingBearingCn,
      biome: null,
      biomeLabelCn: null,
      weather,
      experienceLevel,
      activeEffects,
      armorSummaryCn: armorDetails.summaryCn,
      armorValue: armorDetails.armorValue,
      armorLowDurability: armorDetails.lowDurability,
      wearingGoldArmor: armorDetails.wearingGoldArmor,
      offHandSummaryCn,
      vehicleLabelCn,
      isSleeping,
      spawnPointDistance,
      foodSaturation,
      onFire,
      frozenTicks,
      isInWeb,
      fallingFast,
      inventoryFull,
      dimension,
    };
  }

  const fx = Math.floor(pos.x);
  const fy = Math.floor(pos.y);
  const fz = Math.floor(pos.z);
  const footSample = safeReadBlockAt(bot, { x: fx, y: fy, z: fz });
  const headSample = safeReadBlockAt(bot, { x: fx, y: fy + 1, z: fz });
  const centerBelowSample = safeReadBlockAt(bot, { x: fx, y: fy - 1, z: fz });
  const entOnGround = bot.entity ? Reflect.get(bot.entity as object, 'onGround') : undefined;
  const centerBelowIsEmptyOrFluid =
    centerBelowSample === null ||
    isAirBlockName(centerBelowSample.name) ||
    isWaterBlockName(centerBelowSample.name) ||
    isLavaBlockName(centerBelowSample.name);
  const edgeBelowSample =
    centerBelowIsEmptyOrFluid && entOnGround !== false
      ? readEdgeCornerBelowSample(bot, pos, fy)
      : null;
  const belowSample = edgeBelowSample ?? centerBelowSample;

  const footBlock = footSample?.name ?? null;
  const belowBlock = belowSample?.name ?? null;
  const headBlock = headSample?.name ?? null;
  const footProps = readRawBlockProps(footSample);
  const belowProps = readRawBlockProps(belowSample);

  const biome = footSample?.biomeName ?? belowSample?.biomeName ?? headSample?.biomeName ?? null;
  const biomeLabelCn = formatBiomeReadableCn(biome);
  let light = readLightLevelAt(bot as unknown as McBotLike, { x: fx, y: fy, z: fz });
  if (light.known && (light.combined ?? 0) === 0) {
    const standingInsidePartialBlock = footBlock !== null && !isAirBlockName(footBlock);
    for (let dy = 1; dy <= 2; dy += 1) {
      const upPos = { x: fx, y: fy + dy, z: fz };
      const upSample = safeReadBlockAt(bot, upPos);
      if (upSample === null || !isAirBlockName(upSample.name)) break;
      const upLight = readLightLevelAt(bot as unknown as McBotLike, upPos);
      if (
        upLight.known &&
        ((standingInsidePartialBlock && dy === 1 && (upLight.combined ?? 0) > 0) ||
          ((upLight.skyLight ?? 0) >= 12 && (upLight.combined ?? 0) > 0))
      ) {
        light = upLight;
        break;
      }
    }
  }

  let waterDepth = 0;
  const footWaterlogged = isBlockWaterlogged(footSample);
  const headWaterlogged = isBlockWaterlogged(headSample);
  const headInWater = isWaterBlockName(headBlock) || headWaterlogged;
  const entInWater = bot.entity ? Reflect.get(bot.entity as object, 'isInWater') === true : false;
  const entInLava = bot.entity ? Reflect.get(bot.entity as object, 'isInLava') === true : false;
  const footInWater = entInWater || isWaterBlockName(footBlock) || footWaterlogged || headInWater;
  if (footInWater) {
    for (let dy = 0; dy >= -15; dy -= 1) {
      const sample = safeReadBlockAt(bot, { x: fx, y: fy + dy, z: fz });
      if (sample !== null && (isWaterBlockName(sample.name) || isBlockWaterlogged(sample))) {
        waterDepth += 1;
      } else if (dy < 0) {
        break;
      }
    }
  }

  let bubbleDrag: 'up' | 'down' | null = null;
  const bubbleSample =
    footBlock === 'bubble_column' ? footSample : belowBlock === 'bubble_column' ? belowSample : null;
  if (bubbleSample !== null) {
    const drag = parseBoolBlockProp(readRawBlockProps(bubbleSample)?.['drag']);
    bubbleDrag = drag === true ? 'down' : drag === false ? 'up' : null;
  }

  // 危害与异常物理微环境识别（按姿态眼高 + ±0.24 格水平包络对齐 MC Entity.isInWall()）
  const hazards: string[] = [];
  const eyeHalfWidth = 0.24 - 1e-6;
  const eyeHeight = readSelfEyeHeight(bot, isSleeping);
  const eyeY = Math.floor(pos.y + eyeHeight);
  const eyeCenterSample =
    eyeY === fy + 1
      ? headSample
      : eyeY === fy
        ? footSample
        : safeReadBlockAt(bot, { x: fx, y: eyeY, z: fz }, { includeBiome: false });
  let suffocating = eyeCenterSample !== null && isOpaqueVisualOccluder(eyeCenterSample);
  if (!suffocating) {
    const minX = Math.floor(pos.x - eyeHalfWidth);
    const maxX = Math.floor(pos.x + eyeHalfWidth);
    const minZ = Math.floor(pos.z - eyeHalfWidth);
    const maxZ = Math.floor(pos.z + eyeHalfWidth);
    outerEye: for (let px = minX; px <= maxX; px += 1) {
      for (let pz = minZ; pz <= maxZ; pz += 1) {
        if (px === fx && pz === fz) continue;
        const edgeHead = safeReadBlockAt(bot, { x: px, y: eyeY, z: pz });
        if (edgeHead !== null && isOpaqueVisualOccluder(edgeHead)) {
          suffocating = true;
          break outerEye;
        }
      }
    }
  }
  if (suffocating) {
    hazards.push('头部卡在实心方块中(窒息)');
  }
  if (onFire) {
    hazards.push('身上正在着火');
  }
  if (footBlock === 'fire' || footBlock === 'soul_fire') {
    hazards.push('身处火焰中');
  }
  if (isWalkHazardBlock(footSample, footProps) && footBlock !== 'fire' && footBlock !== 'soul_fire') {
    if (footBlock === 'powder_snow') {
      hazards.push('陷入细雪中(持续冻伤)');
    } else if (footBlock === 'cobweb' || footBlock === 'web') {
      hazards.push('被蜘蛛网缠住');
    } else if (footBlock !== null) {
      hazards.push(`脚触${formatBlockReadableCn(footBlock)}`);
    }
  }
  if (
    belowBlock !== null &&
    belowBlock !== footBlock &&
    isWalkHazardBlock(belowSample, belowProps) &&
    !isLavaBlockName(belowBlock)
  ) {
    hazards.push(`脚踩${formatBlockReadableCn(belowBlock)}(危险)`);
  }
  if (frozenTicks !== null && footBlock !== 'powder_snow') {
    hazards.push('正在受冻伤');
  }
  if (isInWeb && footBlock !== 'cobweb' && footBlock !== 'web') {
    hazards.push('被蜘蛛网缠住');
  }

  let overheadFallingRisk: string | null = null;
  for (let dy = 2; dy <= 3; dy += 1) {
    const up = safeReadBlockAt(bot, { x: fx, y: fy + dy, z: fz });
    if (up === null) break;
    if (isAirBlockName(up.name)) continue;
    if (isFallingBlockName(up.name)) {
      overheadFallingRisk = formatBlockReadableCn(up.name);
      hazards.push(`头顶上方有易塌方${overheadFallingRisk}`);
    }
    break;
  }

  let medium: BodyMedium = 'unknown';
  let mediumLabelCn = '未知';
  if (
    entInLava ||
    isLavaBlockName(footBlock) ||
    isLavaBlockName(headBlock) ||
    isLavaBlockName(belowBlock)
  ) {
    medium = 'lava';
    mediumLabelCn = '身处岩浆险境';
  } else if (isClimbableBlockName(footBlock) || isClimbableBlockName(headBlock)) {
    medium = 'climbing';
    mediumLabelCn = '正在攀爬';
  } else if (headInWater) {
    medium = 'underwater';
    mediumLabelCn = waterDepth >= 2 ? `水下潜游（水深约 ${waterDepth} 格）` : '水下潜游';
  } else if (footInWater) {
    if (bubbleDrag === 'down') {
      medium = waterDepth >= 2 ? 'deep_water' : 'shallow_water';
      mediumLabelCn = '身处下吸气泡柱(海底岩浆块危险)';
    } else if (bubbleDrag === 'up') {
      medium = waterDepth >= 2 ? 'deep_water' : 'shallow_water';
      mediumLabelCn = '身处上升气泡柱';
    } else if (footBlock === 'flowing_water') {
      medium = waterDepth >= 2 ? 'deep_water' : 'shallow_water';
      mediumLabelCn = '涉身流动水中(受水流推动)';
    } else if (waterDepth >= 2) {
      medium = 'deep_water';
      mediumLabelCn = `深水游泳（水深约 ${waterDepth} 格）`;
    } else {
      medium = 'shallow_water';
      mediumLabelCn = footWaterlogged ? '身处含水方块中' : '涉水站立（浅水）';
    }
  } else if (vehicleLabelCn !== null && isWaterBlockName(belowBlock)) {
    medium = 'shallow_water';
    mediumLabelCn = '水面乘船/载具航行';
  } else if (
    entOnGround === false &&
    belowSample !== null &&
    (isAirBlockName(belowSample.name) || isWaterBlockName(belowSample.name))
  ) {
    medium = 'airborne';
    mediumLabelCn = isWaterBlockName(belowSample.name)
      ? fallingFast
        ? '高空快速下坠中（下方为水）'
        : '水面悬空/跳跃中'
      : fallingFast
        ? '高空快速下坠中'
        : '空中/下落中';
  } else if (belowSample !== null || footSample !== null) {
    medium = 'dry_land';
    // 优先展示脚下非整格支撑块 / 危险块 / 爬行块，避免被地底方块掩盖
    const preferFoot =
      footBlock !== null &&
      !isAirBlockName(footBlock) &&
      (isWalkHazardBlock(footSample, footProps) ||
        isSubBlockHeightName(footBlock, footProps) ||
        isClimbableBlockName(footBlock));
    const groundName = preferFoot
      ? formatBlockReadableCn(footBlock)
      : belowBlock !== null &&
          !isAirBlockName(belowBlock) &&
          !isWaterBlockName(belowBlock) &&
          !isLavaBlockName(belowBlock)
        ? formatBlockReadableCn(belowBlock)
        : footBlock !== null &&
            !isAirBlockName(footBlock) &&
            !isWaterBlockName(footBlock) &&
            !isLavaBlockName(footBlock)
          ? formatBlockReadableCn(footBlock)
          : null;
    mediumLabelCn = groundName !== null ? `干地·脚踩${groundName}` : '干地站立';
  }

  return {
    known:
      medium !== 'unknown' ||
      biomeLabelCn !== null ||
      light.known ||
      facingBearingCn !== null ||
      hazards.length > 0,
    medium,
    mediumLabelCn,
    footBlock,
    belowBlock,
    waterDepth,
    oxygenLevel,
    light,
    facingBearingCn,
    biome,
    biomeLabelCn,
    weather,
    experienceLevel,
    activeEffects,
    armorSummaryCn: armorDetails.summaryCn,
    hazards,
    onFire,
    frozenTicks,
    isInWeb,
    suffocating,
    overheadFallingRisk,
    waterlogged: footWaterlogged || headWaterlogged,
    bubbleDrag,
    foodSaturation,
    armorValue: armorDetails.armorValue,
    armorLowDurability: armorDetails.lowDurability,
    wearingGoldArmor: armorDetails.wearingGoldArmor,
    offHandSummaryCn,
    vehicleLabelCn,
    isSleeping,
    spawnPointDistance,
    fallingFast,
    inventoryFull,
    dimension,
  };
}

function describeOxygenNatural(oxygen: number | null, medium: BodyMedium): string | null {
  if (oxygen === null) return null;
  const inWater = medium === 'underwater' || medium === 'deep_water' || medium === 'shallow_water';
  if (!inWater) {
    if (oxygen <= 0) return '氧气耗尽刚离水';
    if (oxygen < 20) return '氧气恢复中';
    return null;
  }
  if (oxygen <= 0) return '正在溺水扣血';
  if (oxygen <= 5) return '氧气危急快憋不住了';
  if (oxygen <= 12) return '氧气偏低需上浮换气';
  if (oxygen < 20) return '水下消耗氧气中';
  return '氧气充足';
}

function describeLightNatural(
  light: LightLevelSnapshot,
  dimension: string | null | undefined,
): string | null {
  if (!light.known || light.combined === null) return null;
  const isNether = typeof dimension === 'string' && dimension.includes('nether');
  if (isNether) {
    const bLight = light.blockLight ?? light.combined;
    return bLight <= 11 ? '偏暗(下界可刷怪)' : '光线充足';
  }
  const hasSplit = light.blockLight !== null;
  if (hasSplit) {
    const blockL = light.blockLight ?? 0;
    const skyEff = light.effectiveSkyLight ?? 0;
    if (blockL === 0 && skyEff === 0) return '极暗(无光源，易刷怪)';
    if (light.combined <= 7) return blockL > 0 ? '昏暗(已有微光不刷怪)' : '昏暗(天光弱，入夜易刷怪)';
    return '光线充足';
  }
  if (light.combined <= 0) return '极暗(无光源，易刷怪)';
  if (light.combined <= 7) return '昏暗(可刷怪)';
  return '光线充足';
}

/** 渲染 `mc-world-view` 使用的本体感知单行文本（最小 Mock 无有效信息时返回 `null`）。 */
export function formatProprioceptionViewLine(snap: ProprioceptionSnapshot): string | null {
  if (!snap.known && snap.facingBearingCn === null && snap.weather === 'clear') {
    return null;
  }
  const parts: string[] = [];
  if (snap.vehicleLabelCn) {
    parts.push(`乘坐${snap.vehicleLabelCn}`);
  }
  if (snap.isSleeping) {
    parts.push('正在床铺睡觉');
  } else if (snap.medium !== 'unknown') {
    parts.push(snap.mediumLabelCn);
  }
  if (snap.hazards && snap.hazards.length > 0) {
    parts.push(`体感警报：${snap.hazards.slice(0, 3).join('、')}`);
  }
  const oxy = describeOxygenNatural(snap.oxygenLevel, snap.medium);
  if (oxy !== null) {
    parts.push(oxy);
  }
  if (snap.biomeLabelCn !== null) {
    parts.push(`群系：${snap.biomeLabelCn}`);
  }
  if (snap.facingBearingCn !== null) {
    parts.push(`面朝：${snap.facingBearingCn}`);
  }
  const lightTxt = describeLightNatural(snap.light, snap.dimension);
  if (lightTxt !== null) {
    parts.push(`光照：${lightTxt}`);
  }
  if (snap.weather === 'thunder') {
    parts.push('天气：雷暴');
  } else if (snap.weather === 'rain') {
    parts.push('天气：下雨');
  }
  if (snap.armorSummaryCn !== null) {
    const scoreTag = snap.armorValue ? `·防御${snap.armorValue}` : '';
    parts.push(`${snap.armorSummaryCn}${scoreTag}`);
  }
  if (snap.offHandSummaryCn) {
    parts.push(snap.offHandSummaryCn);
  }
  if (typeof snap.experienceLevel === 'number' && snap.experienceLevel > 0) {
    parts.push(`经验Lv.${snap.experienceLevel}`);
  }
  if (typeof snap.foodSaturation === 'number' && snap.foodSaturation <= 0) {
    parts.push('饱食隐藏缓冲已空(动作易掉饥饿)');
  }
  if (typeof snap.dimension === 'string' && snap.dimension.includes('nether') && !snap.wearingGoldArmor) {
    parts.push('下界未穿金甲(猪灵会敌对)');
  }
  if (snap.activeEffects.length > 0) {
    parts.push(`状态效果：${snap.activeEffects.join('、')}`);
  }
  if (snap.inventoryFull === true) {
    parts.push('背包已满');
  }
  if (parts.length === 0) return null;
  return `- 本体与微环境：${parts.join('｜')}`;
}
