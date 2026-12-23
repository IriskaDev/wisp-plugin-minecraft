/**
 * 优先级分桶与带相对方位的实体感知（Entity Awareness）：
 *   - 解决水生鱼群/鱿鱼刷屏挤掉近处玩家、敌对怪或掉落物的问题；
 *   - 为每个实体补充相对方位（8 方位中文）、垂直高度差（dy）与可选实体状态；
 *   - `describeObservation` 单参行为保持原样向后兼容；`mc-world-view` 使用本模块分桶摘要。
 */

import {
  normalizePlayerGamemode,
  type BotEntityLike,
  type BotLike,
} from '../connection/bot-session.js';
import type { BodyPosition, ObservedEntity, PlayerGameMode } from '../primitives/types.js';
import type { McBotLike } from '../primitives/world.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';
import {
  createCachedBlockReader,
  formatCompassShortCn,
  hasEntityLineOfSight,
  isAirBlockName,
  isFluidBlockName,
  type CachedBlockReader,
} from './local-geometry.js';
import { formatMcReadableName, sanitizeMcSingleLineText } from './narrative.js';

export type EntityPriorityBucket =
  | 'player'
  | 'hazard_entity'
  | 'hostile'
  | 'passive_land'
  | 'item'
  | 'vehicle'
  | 'other'
  | 'decor'
  | 'aquatic'
  | 'projectile'
  | 'xp_orb';

export interface EnrichedObservedEntity {
  readonly handle: string;
  readonly rawName?: string | null;
  readonly name: string;
  readonly displayName: string;
  readonly category: string | null;
  readonly kind: string;
  readonly bucket: EntityPriorityBucket;
  readonly position: BodyPosition | null;
  readonly distance: number | null;
  readonly directionCn: string | null;
  readonly dy: number | null;
  readonly crouching?: boolean;
  readonly heldItemName?: string | null;
  readonly heldItemCount?: number | null;
  readonly heldItemEnchanted?: boolean;
  readonly offhandItemName?: string | null;
  readonly armorSummary?: readonly string[];
  readonly health?: number | null;
  readonly itemName?: string | null;
  readonly itemCount?: number | null;
  readonly gamemode?: PlayerGameMode | null;
  readonly isSpectator?: boolean;
  readonly isOwner?: boolean;
  readonly hasLineOfSight?: boolean;
  readonly onFire?: boolean;
  readonly sprinting?: boolean;
  readonly swimming?: boolean;
  readonly gliding?: boolean;
  readonly sleeping?: boolean;
  readonly usingItem?: boolean;
  readonly vehicleName?: string | null;
  readonly customName?: string | null;
  readonly isBaby?: boolean;
  readonly tamed?: boolean;
  readonly sitting?: boolean;
  readonly enraged?: boolean;
  readonly isBoss?: boolean;
  readonly creeperSwelling?: boolean;
  readonly creeperPowered?: boolean;
  readonly tntFuseTicks?: number | null;
  readonly dayNeutral?: boolean;
  readonly slimeSize?: number | null;
  readonly villagerProfession?: string | null;
  readonly displayedItem?: string | null;
}

const AQUATIC_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'cod',
  'salmon',
  'tropical_fish',
  'pufferfish',
  'squid',
  'glow_squid',
  'dolphin',
  'turtle',
  'axolotl',
  'tadpole',
]);

const PASSIVE_LAND_NAMES: ReadonlySet<string> = new Set([
  'cow',
  'pig',
  'sheep',
  'chicken',
  'horse',
  'donkey',
  'mule',
  'llama',
  'wolf',
  'cat',
  'fox',
  'rabbit',
  'goat',
  'villager',
  'wandering_trader',
  'iron_golem',
  'snow_golem',
  'bee',
  'camel',
  'sniffer',
  'armadillo',
  'mooshroom',
  'panda',
  'polar_bear',
]);

const VEHICLE_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'boat',
  'oak_boat',
  'spruce_boat',
  'birch_boat',
  'jungle_boat',
  'acacia_boat',
  'dark_oak_boat',
  'mangrove_boat',
  'cherry_boat',
  'bamboo_raft',
  'chest_boat',
  'minecart',
  'chest_minecart',
  'hopper_minecart',
  'furnace_minecart',
]);

const PROJECTILE_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'arrow',
  'spectral_arrow',
  'trident',
  'snowball',
  'egg',
  'ender_pearl',
  'wind_charge',
  'breeze_wind_charge',
  'shulker_bullet',
  'potion',
  'llama_spit',
]);

const HAZARD_ENTITY_EXACT: ReadonlySet<string> = new Set([
  'tnt',
  'primed_tnt',
  'tnt_minecart',
  'end_crystal',
  'fireball',
  'small_fireball',
  'dragon_fireball',
  'wither_skull',
]);

const DECOR_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'item_frame',
  'glow_item_frame',
  'painting',
  'armor_stand',
]);

const SMALL_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'silverfish',
  'endermite',
  'chicken',
  'rabbit',
  'cat',
  'ocelot',
  'wolf',
  'fox',
  'frog',
  'tadpole',
  'axolotl',
  'bat',
  'bee',
  'parrot',
]);

function normalizeEntityKey(raw: string | null | undefined): string {
  return normalizeMcBlockName(raw).replace(/[\s-]+/g, '_');
}

function bucketRank(bucket: EntityPriorityBucket): number {
  switch (bucket) {
    case 'player':
      return 0;
    case 'hazard_entity':
      return 1;
    case 'hostile':
      return 2;
    case 'passive_land':
      return 3;
    case 'item':
      return 4;
    case 'vehicle':
      return 5;
    case 'other':
      return 6;
    case 'decor':
      return 7;
    case 'aquatic':
      return 8;
    case 'projectile':
      return 9;
    case 'xp_orb':
      return 10;
  }
}

const LOW_DISPLAY_VALUE_ITEMS: ReadonlySet<string> = new Set([
  'stick',
  'dirt',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'grass_block',
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'vine',
  'leaf_litter',
  'moss_carpet',
  'sapling',
  'bamboo_sapling',
  'azalea',
  'flowering_azalea',
  'wheat_seeds',
  'melon_seeds',
  'pumpkin_seeds',
  'beetroot_seeds',
  'torchflower_seeds',
  'pitcher_pod',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'pink_petals',
  'wildflowers',
  'wither_rose',
  'spore_blossom',
  'rotten_flesh',
]);

const HIGH_DISPLAY_VALUE_ITEMS: ReadonlySet<string> = new Set([
  'bamboo_block',
  'coal',
  'charcoal',
  'diamond',
  'emerald',
  'lapis_lazuli',
  'redstone',
  'quartz',
  'amethyst_shard',
  'netherite_scrap',
  'netherite_ingot',
  'bow',
  'crossbow',
  'trident',
  'shield',
  'mace',
  'cobblestone',
  'cobbled_deepslate',
  'stone',
  'apple',
  'golden_apple',
  'enchanted_golden_apple',
  'bread',
  'baked_potato',
  'potato',
  'carrot',
  'golden_carrot',
  'beetroot',
  'melon_slice',
  'sweet_berries',
  'glow_berries',
  'cookie',
  'pumpkin_pie',
  'mushroom_stew',
  'rabbit_stew',
  'beetroot_soup',
  'suspicious_stew',
  'honey_bottle',
  'dried_kelp',
  'beef',
  'cooked_beef',
  'porkchop',
  'cooked_porkchop',
  'mutton',
  'cooked_mutton',
  'chicken',
  'cooked_chicken',
  'rabbit',
  'cooked_rabbit',
  'cod',
  'cooked_cod',
  'salmon',
  'cooked_salmon',
]);

/** 掉落物展示价值分层（0=关键材料/工具/食物，1=常规，2=低价值杂物），用于近距排序微调。 */
function readItemEnchanted(itemObj: unknown): boolean {
  if (!itemObj || typeof itemObj !== 'object') return false;
  const ench = Reflect.get(itemObj as object, 'enchants');
  if (Array.isArray(ench) && ench.length > 0) return true;
  const nbt = Reflect.get(itemObj as object, 'nbt');
  if (nbt && typeof nbt === 'object') {
    const val = Reflect.get(nbt as object, 'value');
    if (val && typeof val === 'object' && (Reflect.get(val as object, 'Enchantments') || Reflect.get(val as object, 'StoredEnchantments'))) {
      return true;
    }
  }
  return false;
}

function itemDisplayValueTier(entity: Pick<EnrichedObservedEntity, 'itemName' | 'displayName'>): 0 | 1 | 2 {
  const raw =
    typeof entity.itemName === 'string' && entity.itemName.trim() !== ''
      ? entity.itemName
      : entity.displayName;
  if (!raw || raw.trim().toLowerCase() === 'item') return 1;
  const n = normalizeEntityKey(raw);
  if (
    n.endsWith('_sapling') ||
    n.endsWith('_seeds') ||
    n.endsWith('_tulip') ||
    n.endsWith('_leaves') ||
    n.endsWith('_flower') ||
    LOW_DISPLAY_VALUE_ITEMS.has(n)
  ) {
    return 2;
  }
  if (
    HIGH_DISPLAY_VALUE_ITEMS.has(n) ||
    n.endsWith('_log') ||
    n.endsWith('_stem') ||
    n.endsWith('_wood') ||
    n.endsWith('_planks') ||
    n.endsWith('_ore') ||
    n.startsWith('raw_') ||
    n.endsWith('_ingot') ||
    n.endsWith('_pickaxe') ||
    n.endsWith('_axe') ||
    n.endsWith('_shovel') ||
    n.endsWith('_hoe') ||
    n.endsWith('_sword') ||
    n.endsWith('_helmet') ||
    n.endsWith('_chestplate') ||
    n.endsWith('_leggings') ||
    n.endsWith('_boots')
  ) {
    return 0;
  }
  return 1;
}

function isSuperHighValueItem(name: string | null | undefined): boolean {
  const n = normalizeEntityKey(name);
  return (
    n === 'diamond' ||
    n === 'emerald' ||
    n === 'netherite_ingot' ||
    n === 'netherite_scrap' ||
    n === 'ancient_debris' ||
    n === 'enchanted_golden_apple' ||
    n === 'totem_of_undying' ||
    n === 'elytra' ||
    n === 'trident' ||
    n === 'mace' ||
    n.startsWith('diamond_') ||
    n.startsWith('netherite_')
  );
}

function readMetaSlot(meta: unknown, idx: number): unknown {
  if (meta === null || meta === undefined || typeof meta !== 'object') return undefined;
  if (Array.isArray(meta)) return meta[idx];
  return (meta as Record<string, unknown>)[String(idx)];
}

function extractChatMessageText(value: unknown): string | null {
  if (typeof value === 'string') {
    const s = sanitizeMcSingleLineText(value);
    return s !== '' ? s : null;
  }
  if (value !== null && typeof value === 'object') {
    const toStr = Reflect.get(value, 'toString');
    if (typeof toStr === 'function') {
      try {
        const rendered = (toStr as () => unknown).call(value);
        if (typeof rendered === 'string' && rendered !== '[object Object]') {
          const s = sanitizeMcSingleLineText(rendered);
          if (s !== '') return s;
        }
      } catch {
        /* ignore */
      }
    }
    const json = Reflect.get(value, 'json');
    if (json !== null && json !== undefined && typeof json === 'object') {
      const text = Reflect.get(json, 'text');
      if (typeof text === 'string') {
        const s = sanitizeMcSingleLineText(text);
        if (s !== '') return s;
      }
    }
  }
  return null;
}

function resolveRegistryItemName(
  bot: BotLike | McBotLike | null | undefined,
  itemId: number,
): string | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  const registry = Reflect.get(bot as object, 'registry');
  if (registry === null || registry === undefined || typeof registry !== 'object') return null;
  const items = Reflect.get(registry, 'items');
  if (items === null || items === undefined || typeof items !== 'object') return null;
  const entry = (items as Record<string, unknown>)[String(itemId)];
  if (entry === null || entry === undefined || typeof entry !== 'object') return null;
  const name = Reflect.get(entry, 'name');
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
}

/** 仅允许在 MC 1.21.1 中 metadata[16] 确实表示 is_baby 的生物族。 */
const META16_IS_BABY_MOBS: ReadonlySet<string> = new Set([
  'cow',
  'mooshroom',
  'pig',
  'sheep',
  'chicken',
  'rabbit',
  'horse',
  'donkey',
  'mule',
  'skeleton_horse',
  'zombie_horse',
  'llama',
  'trader_llama',
  'camel',
  'sniffer',
  'armadillo',
  'wolf',
  'cat',
  'ocelot',
  'fox',
  'panda',
  'polar_bear',
  'goat',
  'bee',
  'turtle',
  'axolotl',
  'strider',
  'hoglin',
  'zoglin',
  'villager',
  'wandering_trader',
  'zombie',
  'husk',
  'drowned',
  'zombie_villager',
  'zombified_piglin',
]);

function isEntityBabyFromMeta(normName: string, meta: unknown): boolean {
  if (meta === null || meta === undefined) return false;
  if (normName === 'piglin') {
    return readMetaSlot(meta, 17) === true;
  }
  if (META16_IS_BABY_MOBS.has(normName)) {
    return readMetaSlot(meta, 16) === true;
  }
  return false;
}

export function classifyEntityBucket(
  entity: Pick<ObservedEntity, 'category' | 'displayName' | 'rawName'>,
  rawEnt?: BotEntityLike | null,
): EntityPriorityBucket {
  if (entity.category === 'player') return 'player';
  if (entity.category === 'item') return 'item';
  const norm = normalizeEntityKey(entity.rawName ?? rawEnt?.name ?? entity.displayName);
  const rawMeta = rawEnt ? (rawEnt as unknown as Record<string, unknown>)['metadata'] : undefined;
  if (HAZARD_ENTITY_EXACT.has(norm)) return 'hazard_entity';
  if (norm === 'creeper' && rawMeta !== undefined) {
    const state = readMetaSlot(rawMeta, 16);
    const powered = readMetaSlot(rawMeta, 17);
    const ignited = readMetaSlot(rawMeta, 18);
    if (state === 1 || ignited === true || powered === true) return 'hazard_entity';
  }
  if (norm === 'experience_orb' || norm === 'xp_orb') return 'xp_orb';
  if (
    VEHICLE_ENTITY_NAMES.has(norm) ||
    norm.endsWith('_boat') ||
    norm.endsWith('_chest_boat') ||
    norm.endsWith('_minecart')
  ) {
    return 'vehicle';
  }
  if (DECOR_ENTITY_NAMES.has(norm)) return 'decor';
  if (PROJECTILE_ENTITY_NAMES.has(norm)) return 'projectile';
  if (entity.category === 'hostileMob') return 'hostile';
  if (rawMeta !== undefined) {
    if (norm === 'enderman' && (readMetaSlot(rawMeta, 17) === true || readMetaSlot(rawMeta, 18) === true)) {
      return 'hostile';
    }
    const beeAnger = readMetaSlot(rawMeta, 18);
    if (norm === 'bee' && typeof beeAnger === 'number' && Number.isFinite(beeAnger) && beeAnger > 0) {
      return 'hostile';
    }
    const wolfAnger = readMetaSlot(rawMeta, 21);
    if (norm === 'wolf' && typeof wolfAnger === 'number' && Number.isFinite(wolfAnger) && wolfAnger > 0) {
      return 'hostile';
    }
  }
  if (AQUATIC_ENTITY_NAMES.has(norm)) return 'aquatic';
  if (
    entity.category === 'animal' ||
    entity.category === 'passive' ||
    entity.category === 'passiveMob' ||
    PASSIVE_LAND_NAMES.has(norm)
  ) {
    return 'passive_land';
  }
  return 'other';
}

const VILLAGER_PROFESSION_CN: readonly string[] = [
  '无业',
  '盔甲匠',
  '屠夫',
  '制图师',
  '牧师',
  '农民',
  '渔夫',
  '制箭师',
  '皮匠',
  '图书管理员',
  '石匠',
  '傻子',
  '牧羊人',
  '工具匠',
  '武器匠',
];

function extractRawEntityExtras(
  rawEnt: BotEntityLike | null,
  normName: string,
  bot?: BotLike | McBotLike | null,
): Omit<
  EnrichedObservedEntity,
  'handle' | 'rawName' | 'name' | 'displayName' | 'category' | 'kind' | 'bucket' | 'position' | 'distance' | 'directionCn' | 'dy' | 'itemName' | 'itemCount' | 'gamemode' | 'isSpectator' | 'isOwner' | 'hasLineOfSight'
> {
  if (rawEnt === null) return {};
  const rec = rawEnt as unknown as Record<string, unknown>;
  const meta = rec['metadata'];
  const pose = readMetaSlot(meta, 6);
  const flagsRaw = readMetaSlot(meta, 0);
  const flagsByte = typeof flagsRaw === 'number' ? flagsRaw : 0;
  const crouching = rawEnt.crouching === true || pose === 5 ? true : undefined;
  const onFire = (flagsByte & 0x01) !== 0 ? true : undefined;
  const sprinting = (flagsByte & 0x08) !== 0 ? true : undefined;
  const swimming = (flagsByte & 0x10) !== 0 || rec['swimming'] === true || pose === 3 ? true : undefined;
  const gliding = (flagsByte & 0x80) !== 0 || rec['elytraFlying'] === true || pose === 1 ? true : undefined;
  const sleeping = rec['isSleeping'] === true || pose === 2 ? true : undefined;
  const handRaw = readMetaSlot(meta, 8);
  const handByte = typeof handRaw === 'number' ? handRaw : 0;
  const usingItem = (handByte & 0x01) !== 0 ? true : undefined;

  let heldItemName: string | null = null;
  let heldItemCount: number | null = null;
  let heldItemEnchanted = false;
  const equip = Array.isArray(rawEnt.equipment) ? rawEnt.equipment : null;
  const mainHandObj = rawEnt.heldItem ?? (equip?.[0] && typeof equip[0] === 'object' ? equip[0] : null);
  if (mainHandObj && typeof mainHandObj === 'object') {
    const hn = Reflect.get(mainHandObj as object, 'name');
    if (typeof hn === 'string' && hn.trim() !== '') {
      heldItemName = normalizeEntityKey(hn);
      const hc = Reflect.get(mainHandObj as object, 'count');
      if (typeof hc === 'number' && Number.isFinite(hc) && hc > 1) heldItemCount = Math.floor(hc);
      heldItemEnchanted = readItemEnchanted(mainHandObj);
    }
  }

  let offhandItemName: string | null = null;
  if (equip?.[1] && typeof equip[1] === 'object') {
    const on = Reflect.get(equip[1] as object, 'name');
    if (typeof on === 'string' && on.trim() !== '') offhandItemName = normalizeEntityKey(on);
  }

  const armorSummary: string[] = [];
  if (equip) {
    for (const idx of [5, 4, 3, 2]) {
      const piece = equip[idx];
      if (piece && typeof piece === 'object') {
        const an = Reflect.get(piece as object, 'name');
        if (typeof an === 'string' && an.trim() !== '') armorSummary.push(normalizeEntityKey(an));
      }
    }
  }

  const metaHealthRaw = readMetaSlot(meta, 9);
  const metaHealth = typeof metaHealthRaw === 'number' && Number.isFinite(metaHealthRaw) ? metaHealthRaw : null;
  const rawHealth = typeof rawEnt.health === 'number' && Number.isFinite(rawEnt.health) ? rawEnt.health : metaHealth;
  const health = rawHealth !== null ? Math.round(rawHealth * 10) / 10 : null;

  const vehicleRaw = rec['vehicle'];
  const vehicleName =
    vehicleRaw && typeof vehicleRaw === 'object'
      ? normalizeEntityKey(
          String(
            (vehicleRaw as Record<string, unknown>)['name'] ??
              (vehicleRaw as Record<string, unknown>)['displayName'] ??
              '',
          ),
        ) || null
      : null;

  let customName: string | null = null;
  const getCustomName = rec['getCustomName'];
  if (typeof getCustomName === 'function') {
    try {
      const cn = (getCustomName as () => unknown).call(rawEnt);
      customName = extractChatMessageText(cn);
    } catch {
      /* ignore */
    }
  }
  if (!customName) {
    customName = extractChatMessageText(rec['customName']);
  }

  const isBaby = isEntityBabyFromMeta(normName, meta) ? true : undefined;
  let tamed: boolean | undefined;
  let sitting: boolean | undefined;
  if (normName === 'wolf' || normName === 'cat' || normName === 'parrot') {
    const tameRaw = readMetaSlot(meta, 17);
    const tameByte = typeof tameRaw === 'number' ? tameRaw : 0;
    const ownerUuid = readMetaSlot(meta, 18);
    if ((tameByte & 0x04) !== 0 || (ownerUuid !== undefined && ownerUuid !== null)) tamed = true;
    if ((tameByte & 0x01) !== 0) sitting = true;
  }

  let enraged: boolean | undefined;
  if (normName === 'enderman' && (readMetaSlot(meta, 17) === true || readMetaSlot(meta, 18) === true)) {
    enraged = true;
  }
  const beeAngerTicks = readMetaSlot(meta, 18);
  if (normName === 'bee' && typeof beeAngerTicks === 'number' && Number.isFinite(beeAngerTicks) && beeAngerTicks > 0) {
    enraged = true;
  }
  const wolfAngerTicks = readMetaSlot(meta, 21);
  if (normName === 'wolf' && typeof wolfAngerTicks === 'number' && Number.isFinite(wolfAngerTicks) && wolfAngerTicks > 0) {
    enraged = true;
  }

  let creeperSwelling: boolean | undefined;
  let creeperPowered: boolean | undefined;
  if (normName === 'creeper' && meta !== undefined) {
    if (readMetaSlot(meta, 16) === 1 || readMetaSlot(meta, 18) === true) creeperSwelling = true;
    if (readMetaSlot(meta, 17) === true) creeperPowered = true;
  }

  let tntFuseTicks: number | null = null;
  const fuseRaw = readMetaSlot(meta, 8);
  if ((normName === 'tnt' || normName === 'primed_tnt') && typeof fuseRaw === 'number' && Number.isFinite(fuseRaw)) {
    tntFuseTicks = Math.max(0, Math.floor(fuseRaw));
  }

  const isBoss =
    normName === 'wither' || normName === 'ender_dragon' || normName === 'warden' ? true : undefined;

  let dayNeutral: boolean | undefined;
  if (normName === 'spider' && bot) {
    const timeObj = Reflect.get(bot as object, 'time');
    const tod = timeObj && typeof timeObj === 'object' ? Reflect.get(timeObj as object, 'timeOfDay') : null;
    if (typeof tod === 'number' && tod >= 0 && tod < 12000) {
      dayNeutral = true;
    }
  }

  const slimeSizeRaw = readMetaSlot(meta, 16);
  const slimeSize =
    (normName === 'slime' || normName === 'magma_cube') &&
    typeof slimeSizeRaw === 'number' &&
    Number.isFinite(slimeSizeRaw)
      ? Math.max(1, Math.floor(slimeSizeRaw))
      : null;

  let villagerProfession: string | null = null;
  if (normName === 'villager' && meta !== undefined) {
    const vd = readMetaSlot(meta, 18);
    if (vd && typeof vd === 'object') {
      const profId =
        Reflect.get(vd as object, 'villagerProfession') ?? Reflect.get(vd as object, 'profession');
      if (typeof profId === 'number' && profId >= 0 && profId < VILLAGER_PROFESSION_CN.length) {
        villagerProfession = VILLAGER_PROFESSION_CN[profId] ?? null;
      }
    }
  }

  let displayedItem: string | null = null;
  const frameSlot = readMetaSlot(meta, 8);
  if ((normName === 'item_frame' || normName === 'glow_item_frame') && frameSlot && typeof frameSlot === 'object') {
    const itemN = Reflect.get(frameSlot as object, 'name');
    if (typeof itemN === 'string' && itemN.trim() !== '') {
      displayedItem = normalizeEntityKey(itemN);
    } else {
      const itemId = Reflect.get(frameSlot as object, 'itemId');
      if (typeof itemId === 'number' && Number.isFinite(itemId)) {
        const regName = resolveRegistryItemName(bot, itemId);
        if (regName !== null) {
          displayedItem = normalizeEntityKey(regName);
        }
      }
    }
  }

  return {
    ...(crouching ? { crouching } : {}),
    ...(onFire ? { onFire } : {}),
    ...(sprinting ? { sprinting } : {}),
    ...(swimming ? { swimming } : {}),
    ...(gliding ? { gliding } : {}),
    ...(sleeping ? { sleeping } : {}),
    ...(usingItem ? { usingItem } : {}),
    ...(heldItemName !== null ? { heldItemName } : {}),
    ...(heldItemCount !== null ? { heldItemCount } : {}),
    ...(heldItemEnchanted ? { heldItemEnchanted: true } : {}),
    ...(offhandItemName !== null ? { offhandItemName } : {}),
    ...(armorSummary.length > 0 ? { armorSummary } : {}),
    ...(health !== null ? { health } : {}),
    ...(vehicleName !== null ? { vehicleName } : {}),
    ...(customName !== null ? { customName } : {}),
    ...(isBaby ? { isBaby } : {}),
    ...(tamed ? { tamed } : {}),
    ...(sitting ? { sitting } : {}),
    ...(enraged ? { enraged } : {}),
    ...(creeperSwelling ? { creeperSwelling } : {}),
    ...(creeperPowered ? { creeperPowered } : {}),
    ...(tntFuseTicks !== null ? { tntFuseTicks } : {}),
    ...(isBoss ? { isBoss } : {}),
    ...(dayNeutral ? { dayNeutral } : {}),
    ...(slimeSize !== null ? { slimeSize } : {}),
    ...(villagerProfession !== null ? { villagerProfession } : {}),
    ...(displayedItem !== null ? { displayedItem } : {}),
  };
}

/** 为观测到的实体列表补充相对方位、高度差、优先级分桶与可选实体状态（默认剔除隔墙/深洞不可见实体，玩家始终保留）。 */
export function enrichObservedEntities(
  observed: readonly ObservedEntity[],
  bot: BotLike | McBotLike | null | undefined,
  selfPos: BodyPosition | null,
  options?: {
    readonly filterHidden?: boolean | undefined;
    readonly dimension?: string | null | undefined;
    readonly readBlock?: CachedBlockReader | undefined;
    readonly ownerName?: string | null | undefined;
  },
): readonly EnrichedObservedEntity[] {
  const rawEntities = bot ? Reflect.get(bot as object, 'entities') : undefined;
  const entitiesMap =
    rawEntities !== null && rawEntities !== undefined && typeof rawEntities === 'object'
      ? (rawEntities as Record<string, BotEntityLike | null>)
      : null;
  const rawPlayers = bot ? Reflect.get(bot as object, 'players') : undefined;
  const playersMap =
    rawPlayers !== null && rawPlayers !== undefined && typeof rawPlayers === 'object'
      ? (rawPlayers as Record<string, { readonly username?: string; readonly gamemode?: unknown } | null>)
      : null;
  const shouldFilterHidden =
    options?.filterHidden !== false &&
    bot !== null &&
    bot !== undefined &&
    selfPos !== null &&
    typeof Reflect.get(bot as object, 'blockAt') === 'function';
  const readBlock =
    bot !== null && bot !== undefined && typeof Reflect.get(bot as object, 'blockAt') === 'function'
      ? (options?.readBlock ?? createCachedBlockReader(bot, { includeBiome: false }))
      : undefined;
  const ownerLower = typeof options?.ownerName === 'string' ? options.ownerName.trim().toLowerCase() : '';

  const enriched: EnrichedObservedEntity[] = [];
  for (const e of observed) {
    const rawEnt =
      entitiesMap && Object.hasOwn(entitiesMap, e.handle)
        ? entitiesMap[e.handle] ?? null
        : null;
    const bucket = classifyEntityBucket(e, rawEnt);
    const normName = normalizeEntityKey(e.rawName ?? rawEnt?.name ?? e.displayName);
    const rawMeta = rawEnt ? (rawEnt as unknown as Record<string, unknown>)['metadata'] : undefined;
    const smallTarget =
      bucket === 'item' ||
      SMALL_ENTITY_NAMES.has(normName) ||
      isEntityBabyFromMeta(normName, rawMeta);
    if (
      shouldFilterHidden &&
      bucket !== 'player' &&
      e.position !== null &&
      !isEntityVisuallyPerceivable(bot, selfPos, e.position, {
        bucket,
        dimension: options?.dimension,
        readBlock,
        isSmallEntity: smallTarget,
      })
    ) {
      continue;
    }
    const directionCn =
      selfPos !== null && e.position !== null
        ? formatCompassShortCn(e.position.x - selfPos.x, e.position.z - selfPos.z)
        : null;
    const dy =
      selfPos !== null && e.position !== null
        ? Math.round(e.position.y - selfPos.y)
        : null;
    const extras = extractRawEntityExtras(rawEnt, normName, bot);
    let gamemode: PlayerGameMode | null = e.gamemode ?? null;
    if (bucket === 'player' && gamemode === null) {
      if (playersMap) {
        const lowerName = e.displayName.trim().toLowerCase();
        for (const [k, pEntry] of Object.entries(playersMap)) {
          if (!pEntry) continue;
          const u = typeof pEntry.username === 'string' && pEntry.username !== '' ? pEntry.username : k;
          if (u.toLowerCase() === lowerName) {
            gamemode = normalizePlayerGamemode(pEntry.gamemode);
            break;
          }
        }
      }
      if (gamemode === null && rawEnt !== null) {
        gamemode = normalizePlayerGamemode(rawEnt.gamemode);
      }
    }
    const isSpectator = bucket === 'player' && (e.isSpectator === true || gamemode === 'spectator');
    const isOwner = bucket === 'player' && ownerLower !== '' && e.displayName.trim().toLowerCase() === ownerLower;
    const playerLos =
      bucket === 'player' && readBlock !== undefined && selfPos !== null && e.position !== null
        ? hasEntityLineOfSight(readBlock, selfPos, e.position)
        : undefined;

    const resolvedRawName =
      typeof e.rawName === 'string' && e.rawName.trim() !== ''
        ? normalizeEntityKey(e.rawName)
        : typeof rawEnt?.name === 'string' && rawEnt.name.trim() !== ''
          ? normalizeEntityKey(rawEnt.name)
          : null;
    enriched.push({
      handle: e.handle,
      ...(resolvedRawName !== null ? { rawName: resolvedRawName } : {}),
      name: e.displayName,
      displayName: e.displayName,
      category: e.category,
      kind: e.category ?? 'unknown',
      bucket,
      position: e.position,
      distance: e.distance,
      directionCn,
      dy,
      ...extras,
      ...(e.category === 'item'
        ? { itemName: e.itemName ?? null, itemCount: e.itemCount ?? null }
        : {}),
      ...(gamemode !== null ? { gamemode } : {}),
      ...(isSpectator ? { isSpectator: true } : {}),
      ...(isOwner ? { isOwner: true } : {}),
      ...(playerLos !== undefined ? { hasLineOfSight: playerLos } : {}),
    });
  }

  return enriched.sort((a, b) => {
    const rDiff = bucketRank(a.bucket) - bucketRank(b.bucket);
    if (rDiff !== 0) return rDiff;
    if (a.bucket === 'player' && b.bucket === 'player') {
      if ((a.isOwner === true) !== (b.isOwner === true)) return a.isOwner === true ? -1 : 1;
    }
    const da = a.distance ?? Number.POSITIVE_INFINITY;
    const db = b.distance ?? Number.POSITIVE_INFINITY;
    if (a.bucket === 'item') {
      const ta = itemDisplayValueTier(a);
      const tb = itemDisplayValueTier(b);
      const tierPenalty = (tier: 0 | 1 | 2, name: string | null | undefined): number => {
        if (tier === 0) return isSuperHighValueItem(name) ? -2 : 0;
        if (tier === 1) return 2.5;
        return 4.2;
      };
      const sa = da + tierPenalty(ta, a.itemName);
      const sb = db + tierPenalty(tb, b.itemName);
      if (sa !== sb) return sa - sb;
      if (ta !== tb) return ta - tb;
    }
    return da - db;
  });
}

function formatDistanceWithBearing(
  distance: number | null,
  bucket: EntityPriorityBucket,
  directionCn: string | null,
  dy: number | null,
): string {
  const dirPart = directionCn !== null && directionCn !== '原地附近' ? directionCn : '';
  let distPart = '';
  if (typeof distance === 'number' && Number.isFinite(distance)) {
    const exact = distance <= 12 || bucket === 'player' || bucket === 'hostile';
    const meters = exact ? Math.max(1, Math.round(distance)) : Math.max(12, Math.round(distance / 4) * 4);
    distPart = exact ? `${meters} 格` : `约 ${meters} 格`;
  }
  const dyPart = dy !== null && Math.abs(dy) >= 4 ? (dy > 0 ? `高${dy}格` : `低${Math.abs(dy)}格`) : '';
  return [dirPart, distPart, dyPart].filter(Boolean).join('·');
}

function formatSingleEntityEntry(e: EnrichedObservedEntity): string {
  const loc = formatDistanceWithBearing(e.distance, e.bucket, e.directionCn, e.dy);
  if (e.bucket === 'item') {
    const rawItem = typeof e.itemName === 'string' && e.itemName.trim() !== '' ? e.itemName : e.displayName;
    const label =
      rawItem === '' || rawItem.toLowerCase() === 'item'
        ? '未知物品'
        : formatMcReadableName(rawItem, 'item');
    const cnt = typeof e.itemCount === 'number' && e.itemCount > 1 ? `×${Math.floor(e.itemCount)}` : '';
    return `${label}${cnt}（掉落物${loc ? `·${loc}` : ''}）`;
  }
  const norm = normalizeEntityKey(e.rawName ?? e.displayName);
  const entityLabel =
    e.bucket === 'player'
      ? sanitizeMcSingleLineText(e.displayName) || '玩家'
      : e.customName
        ? `${formatMcReadableName(norm, 'entity')}「${e.customName}」`
        : formatMcReadableName(norm, 'entity');
  const isVillager = norm === 'villager' || norm === 'wandering_trader';
  const catLabel =
    e.bucket === 'player'
      ? e.isSpectator === true
        ? '旁观玩家·仅观战不可交互'
        : e.gamemode === 'creative'
          ? '创造模式玩家'
          : e.gamemode === 'adventure'
            ? '冒险模式玩家'
            : '玩家'
      : e.bucket === 'hazard_entity'
        ? '高危实体'
        : e.bucket === 'hostile'
          ? e.isBoss === true
            ? 'Boss敌对生物'
            : e.dayNeutral === true
              ? '中立蜘蛛(白天不主动攻击)'
              : '敌对生物'
          : isVillager
            ? e.villagerProfession
              ? `村民·${e.villagerProfession}`
              : '村民'
            : e.bucket === 'passive_land'
              ? '动物'
              : e.bucket === 'vehicle'
                ? '载具'
                : e.bucket === 'projectile'
                  ? '投射物'
                  : e.bucket === 'decor'
                    ? '装饰物'
                    : e.bucket === 'xp_orb'
                      ? '经验球'
                      : e.bucket === 'aquatic'
                        ? '水生生物'
                        : '实体';
  const extraParts: string[] = [catLabel];
  if (e.bucket === 'player' && e.isOwner === true) extraParts.push('主人');
  if (loc) extraParts.push(loc);
  if (e.hasLineOfSight === false) extraParts.push('隔墙/遮挡');
  if (e.creeperSwelling === true) extraParts.push('正在蓄爆嘶嘶响!');
  if (e.creeperPowered === true) extraParts.push('闪电苦力怕');
  if (e.tntFuseTicks !== undefined && e.tntFuseTicks !== null) {
    extraParts.push(`引信约${(e.tntFuseTicks / 20).toFixed(1)}秒`);
  }
  if (e.enraged === true) extraParts.push('已被激怒');
  if (e.tamed === true) extraParts.push(e.sitting === true ? '已驯服·坐下中' : '已驯服');
  if (e.isBaby === true) extraParts.push('幼年');
  if (e.onFire === true) extraParts.push('着火中');
  if (e.crouching === true) extraParts.push('潜行中');
  if (e.sleeping === true) extraParts.push('睡觉中');
  if (e.swimming === true) extraParts.push('游泳中');
  if (e.gliding === true) extraParts.push('鞘翅滑翔');
  if (e.usingItem === true) extraParts.push('使用物品/蓄力中');
  if (e.vehicleName) extraParts.push(`骑乘${formatMcReadableName(e.vehicleName, 'entity')}`);
  if (e.displayedItem) extraParts.push(`展示:${formatMcReadableName(e.displayedItem, 'item')}`);
  if (e.heldItemName) {
    const heldCnt = typeof e.heldItemCount === 'number' && e.heldItemCount > 1 ? `×${e.heldItemCount}` : '';
    const heldEnch = e.heldItemEnchanted === true ? '(附魔)' : '';
    extraParts.push(`手持${formatMcReadableName(e.heldItemName, 'item')}${heldCnt}${heldEnch}`);
  }
  if (e.offhandItemName) extraParts.push(`副手${formatMcReadableName(e.offhandItemName, 'item')}`);
  if (e.armorSummary && e.armorSummary.length > 0 && e.bucket !== 'player') {
    extraParts.push(`着甲(${e.armorSummary.slice(0, 2).map((a) => formatMcReadableName(a, 'item')).join('/')})`);
  }
  if (typeof e.health === 'number' && Number.isFinite(e.health) && e.bucket === 'player') {
    if (e.health <= 6) {
      extraParts.push(`重伤(约${Math.max(1, Math.round(e.health / 2))}颗心)`);
    } else if (e.health <= 14) {
      extraParts.push(`受伤(约${Math.round(e.health / 2)}颗心)`);
    }
  }
  return `${entityLabel}（${extraParts.join('·')}）`;
}

/**
 * 渲染优先级分桶、带方位的 `周围视野` 文本，防止鱼群/经验球挤占玩家/敌对怪/陆地动物席位，并聚合同名掉落物与统计溢出。
 */
export function formatPrioritizedEntitiesViewText(entities: readonly EnrichedObservedEntity[]): string {
  if (entities.length === 0) return '附近没有可见实体';

  // 先聚合相同注册名且相距 <= 8 格的邻近掉落物，避免跨 32 格把远近两堆错合并到同一坐标
  const collapsed: EnrichedObservedEntity[] = [];
  const itemClusters = new Map<string, number[]>();
  for (const ent of entities) {
    if (ent.bucket === 'item') {
      const itemKey = normalizeEntityKey(ent.itemName ?? ent.displayName);
      if (itemKey !== '' && itemKey !== 'item') {
        let clusterIdxs = itemClusters.get(itemKey);
        let merged = false;
        if (clusterIdxs !== undefined) {
          for (const existingIdx of clusterIdxs) {
            const prev = collapsed[existingIdx]!;
            const canMerge =
              prev.position === null ||
              ent.position === null ||
              Math.hypot(
                prev.position.x - ent.position.x,
                prev.position.y - ent.position.y,
                prev.position.z - ent.position.z,
              ) <= 8;
            if (canMerge) {
              const prevCnt = typeof prev.itemCount === 'number' ? prev.itemCount : 1;
              const addCnt = typeof ent.itemCount === 'number' ? ent.itemCount : 1;
              collapsed[existingIdx] = {
                ...prev,
                itemCount: prevCnt + addCnt,
              };
              merged = true;
              break;
            }
          }
        }
        if (merged) continue;
        if (clusterIdxs === undefined) {
          clusterIdxs = [];
          itemClusters.set(itemKey, clusterIdxs);
        }
        clusterIdxs.push(collapsed.length);
      }
    }
    collapsed.push(ent);
  }

  const limits: Readonly<Record<EntityPriorityBucket, number>> = {
    player: 6,
    hazard_entity: 4,
    hostile: 4,
    passive_land: 3,
    item: 3,
    vehicle: 2,
    other: 2,
    decor: 2,
    aquatic: 2,
    projectile: 2,
    xp_orb: 1,
  };
  const totalCounts: Record<EntityPriorityBucket, number> = {
    player: 0,
    hazard_entity: 0,
    hostile: 0,
    passive_land: 0,
    item: 0,
    vehicle: 0,
    other: 0,
    decor: 0,
    aquatic: 0,
    projectile: 0,
    xp_orb: 0,
  };
  const shownCounts: Record<EntityPriorityBucket, number> = {
    player: 0,
    hazard_entity: 0,
    hostile: 0,
    passive_land: 0,
    item: 0,
    vehicle: 0,
    other: 0,
    decor: 0,
    aquatic: 0,
    projectile: 0,
    xp_orb: 0,
  };
  for (const ent of collapsed) {
    totalCounts[ent.bucket] += 1;
  }

  // 为 10 格内近身掉落物保留最多 2 个保底名额，避免被满地动物/载具挤出前 10 槽
  const nearbyItemsCount = collapsed.filter(
    (e) => e.bucket === 'item' && (e.distance === null || e.distance <= 10),
  ).length;
  const reservedItemSlots = Math.min(2, nearbyItemsCount);
  const shownEntries: EnrichedObservedEntity[] = [];
  const pickedSet = new Set<EnrichedObservedEntity>();
  for (const ent of collapsed) {
    if (shownEntries.length >= 10) break;
    if (shownCounts[ent.bucket] >= limits[ent.bucket]) continue;
    const isLowerThanItem = bucketRank(ent.bucket) > bucketRank('item');
    const isDeferredForNearbyItems =
      (isLowerThanItem || ent.bucket === 'passive_land') &&
      shownCounts.item < reservedItemSlots &&
      10 - shownEntries.length <= reservedItemSlots - shownCounts.item;
    if (isDeferredForNearbyItems) continue;
    shownCounts[ent.bucket] += 1;
    shownEntries.push(ent);
    pickedSet.add(ent);
  }
  if (shownEntries.length < 10) {
    for (const ent of collapsed) {
      if (shownEntries.length >= 10) break;
      if (pickedSet.has(ent)) continue;
      if (shownCounts[ent.bucket] >= limits[ent.bucket]) continue;
      shownCounts[ent.bucket] += 1;
      shownEntries.push(ent);
      pickedSet.add(ent);
    }
  }
  const shown = shownEntries.map((ent) => formatSingleEntityEntry(ent));

  const overflowLabels: Readonly<Record<EntityPriorityBucket, string>> = {
    player: '玩家',
    hazard_entity: '高危实体',
    hostile: '敌对生物',
    passive_land: '动物',
    item: '掉落物',
    vehicle: '载具',
    other: '实体',
    decor: '装饰物',
    aquatic: '水生生物',
    projectile: '投射物',
    xp_orb: '经验球',
  };
  for (const bucket of [
    'player',
    'aquatic',
    'hostile',
    'passive_land',
    'item',
    'hazard_entity',
    'vehicle',
    'other',
    'decor',
  ] as const) {
    const hidden = totalCounts[bucket] - shownCounts[bucket];
    if (hidden > 0) {
      shown.push(`另有${overflowLabels[bucket]}×${hidden}`);
    }
  }
  return `附近：${shown.join('、')}`;
}

export interface FarEntityGroup {
  readonly label: string;
  readonly bucket: EntityPriorityBucket;
  readonly directionCn: string;
  readonly approxDistance: number;
  readonly count: number;
  readonly isSpectator?: boolean;
}

function farBucketRank(bucket: EntityPriorityBucket): number {
  switch (bucket) {
    case 'player':
      return 0;
    case 'hazard_entity':
      return 1;
    case 'hostile':
      return 2;
    case 'passive_land':
      return 3;
    case 'vehicle':
      return 4;
    case 'other':
      return 5;
    case 'aquatic':
      return 6;
    case 'decor':
      return 7;
    case 'projectile':
      return 8;
    case 'xp_orb':
      return 9;
    case 'item':
      return 10;
  }
}

const NATURAL_ROCK_ROOF_BLOCKS: ReadonlySet<string> = new Set([
  'stone',
  'deepslate',
  'granite',
  'diorite',
  'andesite',
  'tuff',
  'dirt',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'grass_block',
  'gravel',
  'sand',
  'red_sand',
  'sandstone',
  'red_sandstone',
  'calcite',
  'dripstone_block',
  'clay',
  'mud',
  'terracotta',
  'moss_block',
]);

function isNaturalRockRoofBlock(name: string): boolean {
  return (
    NATURAL_ROCK_ROOF_BLOCKS.has(name) ||
    name.endsWith('_ore') ||
    name.startsWith('deepslate_') ||
    name.endsWith('_terracotta')
  );
}

/**
 * 过滤地下深层洞穴或山体封闭空洞内的非玩家生物（支持大型高顶溶洞、同高度山体洞穴、无天光深坑与未加载深层区块）。
 */
export function isLikelyUndergroundHiddenEntity(
  bot: BotLike | McBotLike | null | undefined,
  selfPos: BodyPosition | null,
  entPos: BodyPosition | null,
  options?: {
    readonly dimension?: string | null | undefined;
    readonly readBlock?: CachedBlockReader | undefined;
    readonly passedLineOfSight?: boolean | undefined;
  },
): boolean {
  if (
    bot === null ||
    bot === undefined ||
    selfPos === null ||
    entPos === null ||
    typeof Reflect.get(bot as object, 'blockAt') !== 'function'
  ) {
    return false;
  }
  const readBlock = options?.readBlock ?? createCachedBlockReader(bot, { includeBiome: false });
  const ex = Math.floor(entPos.x);
  const ey = Math.floor(entPos.y);
  const ez = Math.floor(entPos.z);
  const sy = Math.floor(selfPos.y);
  const vertDrop = selfPos.y - entPos.y;
  const dist3d = Math.hypot(entPos.x - selfPos.x, entPos.y - selfPos.y, entPos.z - selfPos.z);
  const isOverworldLike = options?.dimension !== 'the_nether' && options?.dimension !== 'the_end';

  const atEnt = readBlock(ex, ey, ez);
  const above1 = readBlock(ex, ey + 1, ez);
  const entSkyLight = above1?.skyLight ?? atEnt?.skyLight ?? null;
  const inCaveAir = above1?.name === 'cave_air' || atEnt?.name === 'cave_air';
  const sx = Math.floor(selfPos.x);
  const sz = Math.floor(selfPos.z);
  const selfAt = readBlock(sx, sy, sz);
  const selfAbove1 = readBlock(sx, sy + 1, sz);
  const selfSkyLight = selfAbove1?.skyLight ?? selfAt?.skyLight ?? null;
  const selfInCaveAir = selfAbove1?.name === 'cave_air' || selfAt?.name === 'cave_air';
  const selfAlsoUnderground = selfSkyLight === 0 || selfInCaveAir;
  let sawLoaded = atEnt !== null || above1 !== null;

  let solidTotal = 0;
  let solidBelowSelf = 0;
  let naturalRockRoof = 0;
  const maxScanDy = Math.min(80, Math.max(32, sy - ey + 4));

  for (let dy = 2; dy <= maxScanDy; dy += 1) {
    const sample = readBlock(ex, ey + dy, ez);
    if (sample === null) continue;
    sawLoaded = true;
    const n = normalizeMcBlockName(sample.name);
    if (
      isAirBlockName(n) ||
      isFluidBlockName(n) ||
      n.endsWith('_leaves') ||
      n === 'azalea' ||
      n === 'flowering_azalea' ||
      n === 'glass' ||
      n.endsWith('_glass') ||
      n === 'glass_pane' ||
      n.endsWith('_glass_pane') ||
      sample.boundingBox === 'empty'
    ) {
      continue;
    }
    solidTotal += 1;
    if (ey + dy <= sy) {
      solidBelowSelf += 1;
    }
    if (isNaturalRockRoofBlock(n)) {
      naturalRockRoof += 1;
    }
    if (solidTotal >= 2 && (solidBelowSelf >= 2 || naturalRockRoof >= 2)) {
      break;
    }
  }

  if (
    vertDrop >= 6 &&
    solidBelowSelf >= 2 &&
    (entSkyLight === null || entSkyLight === 0 || inCaveAir) &&
    !(selfAlsoUnderground && options?.passedLineOfSight === true && dist3d <= 16 && sawLoaded)
  ) {
    return true;
  }
  if (!selfAlsoUnderground) {
    if (isOverworldLike && vertDrop >= 8 && entSkyLight === 0 && dist3d > 24) return true;
    if (isOverworldLike && entSkyLight === 0 && naturalRockRoof >= 2 && dist3d > 20) return true;
    if (inCaveAir && solidTotal >= 2 && dist3d > 20) return true;
  }
  if (isOverworldLike && !sawLoaded && dist3d > 32 && selfPos.y >= 58 && entPos.y <= 45 && vertDrop >= 20) {
    return true;
  }
  return false;
}

/** 判断目标实体是否满足真实视线（3D DDA）与反地下透视过滤；玩家实体始终保留。 */
export function isEntityVisuallyPerceivable(
  bot: BotLike | McBotLike | null | undefined,
  selfPos: BodyPosition | null,
  entPos: BodyPosition | null,
  options?: {
    readonly bucket?: EntityPriorityBucket | undefined;
    readonly dimension?: string | null | undefined;
    readonly readBlock?: CachedBlockReader | undefined;
    readonly requireLineOfSight?: boolean | undefined;
    readonly isSmallEntity?: boolean | undefined;
  },
): boolean {
  if (options?.bucket === 'player') return true;
  if (
    bot === null ||
    bot === undefined ||
    selfPos === null ||
    entPos === null ||
    typeof Reflect.get(bot as object, 'blockAt') !== 'function'
  ) {
    return true;
  }
  const readBlock = options?.readBlock ?? createCachedBlockReader(bot, { includeBiome: false });
  const losOpts =
    options?.isSmallEntity === true || options?.bucket === 'item'
      ? { heightOffsets: [0.2, 0.45, 0.75] as const }
      : undefined;
  const passedLineOfSight =
    options?.requireLineOfSight !== false ? hasEntityLineOfSight(readBlock, selfPos, entPos, losOpts) : false;
  if (options?.requireLineOfSight !== false && !passedLineOfSight) {
    return false;
  }
  if (
    isLikelyUndergroundHiddenEntity(bot, selfPos, entPos, {
      dimension: options?.dimension,
      readBlock,
      passedLineOfSight,
    })
  ) {
    return false;
  }
  return true;
}

const SETTLEMENT_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'villager',
  'wandering_trader',
  'iron_golem',
  '村民',
  '流浪商人',
  '铁傀儡',
]);

function effectiveFarRank(g: {
  readonly bucket: EntityPriorityBucket;
  readonly isSettlement: boolean;
}): number {
  return g.isSettlement ? 2.5 : farBucketRank(g.bucket);
}

/**
 * 将详细视距外（如 32–96 格）的远方实体按方位与种类聚合成低噪概览；过滤隔墙/地下洞穴生物，并为动物食物源与村落核心实体保留公平配额。
 */
export function summarizeFarEntities(
  observed: readonly ObservedEntity[],
  bot: BotLike | McBotLike | null | undefined,
  selfPos: BodyPosition | null,
  options?: {
    readonly dimension?: string | null | undefined;
    readonly readBlock?: CachedBlockReader | undefined;
  },
): readonly FarEntityGroup[] {
  if (observed.length === 0) return [];
  const enriched = enrichObservedEntities(observed, bot, selfPos, {
    filterHidden: true,
    dimension: options?.dimension,
    readBlock: options?.readBlock,
  });
  interface AccumGroup {
    label: string;
    bucket: EntityPriorityBucket;
    isSettlement: boolean;
    directionCn: string;
    minDistance: number;
    count: number;
    isSpectator?: boolean;
  }
  const byKey = new Map<string, AccumGroup>();
  for (const ent of enriched) {
    if (ent.bucket === 'item' || ent.bucket === 'xp_orb' || ent.bucket === 'projectile') continue;
    const isSettlement =
      ent.bucket !== 'player' && SETTLEMENT_ENTITY_NAMES.has(normalizeEntityKey(ent.rawName ?? ent.name));
    const label =
      ent.bucket === 'player'
        ? sanitizeMcSingleLineText(ent.displayName) || '玩家'
        : formatMcReadableName(ent.rawName ?? ent.displayName, 'entity');
    const dir = ent.directionCn !== null && ent.directionCn !== '原地附近' ? ent.directionCn : '远方';
    const dist =
      typeof ent.distance === 'number' && Number.isFinite(ent.distance)
        ? ent.distance
        : Number.POSITIVE_INFINITY;
    const specKey = ent.bucket === 'player' && ent.isSpectator === true ? '|spec' : '';
    const settleKey = isSettlement ? '|settle' : '';
    const key = `${ent.bucket}|${dir}|${label}${specKey}${settleKey}`;
    const prev = byKey.get(key);
    if (prev) {
      prev.count += 1;
      if (dist < prev.minDistance) prev.minDistance = dist;
    } else {
      byKey.set(key, {
        label,
        bucket: ent.bucket,
        isSettlement,
        directionCn: dir,
        minDistance: dist,
        count: 1,
        ...(ent.bucket === 'player' && ent.isSpectator === true ? { isSpectator: true } : {}),
      });
    }
  }
  if (byKey.size === 0) return [];

  const sortedAll = Array.from(byKey.values()).sort((a, b) => {
    const rDiff = effectiveFarRank(a) - effectiveFarRank(b);
    if (rDiff !== 0) return rDiff;
    if (b.count !== a.count) return b.count - a.count;
    return a.minDistance - b.minDistance;
  });

  const maxTotal = 8;
  const reservedSettlementCap = 2;
  let usedSettlement = 0;
  const reservedCaps: Readonly<Record<EntityPriorityBucket, number>> = {
    player: 2,
    hazard_entity: 2,
    hostile: 3,
    passive_land: 3,
    vehicle: 1,
    other: 1,
    decor: 1,
    aquatic: 1,
    projectile: 0,
    xp_orb: 0,
    item: 0,
  };
  const usedCounts: Record<EntityPriorityBucket, number> = {
    player: 0,
    hazard_entity: 0,
    hostile: 0,
    passive_land: 0,
    vehicle: 0,
    other: 0,
    decor: 0,
    aquatic: 0,
    projectile: 0,
    xp_orb: 0,
    item: 0,
  };
  const selectedSet = new Set<AccumGroup>();
  const selected: AccumGroup[] = [];

  for (const g of sortedAll) {
    if (selected.length >= maxTotal) break;
    if (g.isSettlement) {
      if (usedSettlement < reservedSettlementCap) {
        usedSettlement += 1;
        selectedSet.add(g);
        selected.push(g);
      }
      continue;
    }
    if (usedCounts[g.bucket] < reservedCaps[g.bucket]) {
      usedCounts[g.bucket] += 1;
      selectedSet.add(g);
      selected.push(g);
    }
  }
  if (selected.length < maxTotal) {
    for (const g of sortedAll) {
      if (selected.length >= maxTotal) break;
      if (selectedSet.has(g)) continue;
      selectedSet.add(g);
      selected.push(g);
    }
  }

  selected.sort((a, b) => {
    const rDiff = effectiveFarRank(a) - effectiveFarRank(b);
    if (rDiff !== 0) return rDiff;
    if (b.count !== a.count) return b.count - a.count;
    return a.minDistance - b.minDistance;
  });

  return selected.map((g) => ({
    label: g.label,
    bucket: g.bucket,
    directionCn: g.directionCn,
    approxDistance: Number.isFinite(g.minDistance)
      ? Math.max(32, Math.round(g.minDistance / 5) * 5)
      : 64,
    count: g.count,
    ...(g.isSpectator === true ? { isSpectator: true } : {}),
  }));
}

function farEntityMeasureWord(bucket: EntityPriorityBucket, label: string): string {
  if (bucket === 'vehicle') {
    if (label.includes('矿车')) return '辆';
    return '艘';
  }
  if (bucket === 'decor' || (bucket === 'hazard_entity' && (label.includes('TNT') || label.includes('水晶')))) {
    return '个';
  }
  return '只';
}

/** 渲染 `远方视野（32–96 格简略）` 行；无有效远方实体时返回 null。 */
export function formatFarEntitiesViewLine(
  groups: readonly FarEntityGroup[],
  detailedRadius: number,
  farHorizon: number,
): string | null {
  if (groups.length === 0) return null;
  const parts = groups.map((g) => {
    const unit = farEntityMeasureWord(g.bucket, g.label);
    const what =
      g.bucket === 'player'
        ? g.isSpectator === true
          ? g.count > 1
            ? `${g.count} 名旁观玩家 ${g.label}（仅观战）`
            : `旁观玩家 ${g.label}（仅观战）`
          : g.count > 1
            ? `${g.count} 名玩家 ${g.label}`
            : `玩家 ${g.label}`
        : `${g.count} ${unit}${g.label}`;
    return `${g.directionCn}约 ${g.approxDistance} 格有 ${what}`;
  });
  return `- 远方视野（${detailedRadius}–${farHorizon} 格简略）：${parts.join('、')}`;
}
