/**
 * MC 实时状态槽渲染与 6 类情绪叙事埋点。
 *
 * 职责：
 *   1. 输出两个低显著、可覆写的实时状态槽（`McStateSlotUpdate`）：
 *      - `self.vitals`：生命、饱食、坐标、悬空、手持工具耐久与昼夜时段（断线/不可读时 `clear`）；
 *      - `scene.nearby`：附近玩家与生物自然中文摘要（无可见实体时若此前有值则 `clear`）。
 *   2. 产出 6 类高情绪价值叙事事件（`McNarrativeEvent`，带独立冷却防刷屏）：
 *      - `vitals.critical`：生命危急（<= 6，<= 4 升 `critical`）或单次重创（drop >= 6）；
 *      - `reflex.escape`：反射脱险的自然语言转译（不泄漏 `retreat-step` / `on-damaged` 等内部 ID；
 *        未执行或被中断时不编造经历）；
 *      - `tool.wear` / `tool.broke`：手持工具低耐久与损坏（损坏与低耐久分离冷却，避免被吞掉）；
 *      - `activity.outcome`：陪伴活动 / 行为脚本的完成、部分完成、遇阻或结果不明汇报；
 *      - `companion.distance`：同伴走远或脱离视野（仅在真正发出提醒后翻转状态，不因冷却吞掉）；
 *      - `world.dusk`：白天切入黄昏/夜晚预警。
 *   3. 按实体 / 身体维度（`scopeKey`，默认 `entityId`）完全隔离状态，
 *      离服/断线/死亡时调用 `clearBody(scopeKey)` 释放全部缓存。
 */

import type { BodyVitals, Json } from '../primitives/types.js';
import type { InventorySummary, InventoryToolEntry } from '../primitives/tool-strategy.js';
import type { CombatReadinessResult } from '../primitives/combat-readiness.js';
import type { IndoorStatusDiagnosis } from '../primitives/world.js';
import type { McEnvironmentExtras } from '../connection/bot-session.js';
import {
  SlotEmitter,
  buildStateSlotUpdate,
  type McStateSlotUpdate,
} from './slot-emitter.js';

/** 情绪叙事类别（`tool.broke` 与 `tool.wear` 拥有独立冷却）。 */
export type McNarrativeCategory =
  | 'vitals.critical'
  | 'reflex.escape'
  | 'tool.wear'
  | 'tool.broke'
  | 'activity.outcome'
  | 'companion.distance'
  | 'world.dusk'
  | 'world.dawn'
  | 'world.insomnia';

/** 叙事领域标签。 */
export type McNarrativeDomain = 'world' | 'vitals' | 'activity' | 'social' | 'system';

/** 叙事显著性级别。 */
export type McNarrativeSalience = 'high' | 'critical';

/** 叙事记忆价值提示。 */
export type McNarrativeMemoryHint = 'highlight' | 'milestone';

/** 本地叙事事件（供 MC 插件转为统一循环的 `observation` 触发）。 */
export interface McNarrativeEvent {
  readonly id: string;
  readonly entityId: string;
  readonly eventKey: string;
  readonly category: McNarrativeCategory;
  readonly domain: McNarrativeDomain;
  readonly salience: McNarrativeSalience;
  readonly memoryHint: McNarrativeMemoryHint;
  readonly salienceReason: string;
  readonly text: string;
  readonly occurredAt: string;
  readonly data: Json;
}

/** 各叙事类别默认冷却时间（毫秒）。 */
export const DEFAULT_NARRATIVE_COOLDOWNS_MS: Readonly<Record<McNarrativeCategory, number>> = {
  'vitals.critical': 15_000,
  'reflex.escape': 8_000,
  'tool.wear': 25_000,
  'tool.broke': 5_000,
  'activity.outcome': 5_000,
  'companion.distance': 20_000,
  'world.dusk': 60_000,
  'world.dawn': 60_000,
  'world.insomnia': 120_000,
};

const SLOT_TTL_MS = 90_000;
const SLOT_MIN_INTERVAL_MS = 1_500;
const MAX_SLOT_TEXT_BYTES = 280;
const COMPANION_CLOSE_DIST = 12;
const COMPANION_FAR_DIST = 24;
const COMPANION_RECLOSE_DIST = 16;
const TRACKED_PLAYER_STALE_MS = 10 * 60_000;
const MAX_TRACKED_PLAYERS = 64;

export interface McNarrativeOptions {
  readonly cooldownsMs?: Partial<Record<McNarrativeCategory, number>>;
}

export interface ObservedEntityView {
  readonly handle?: string;
  readonly displayName?: string;
  readonly category?: string | null;
  readonly distance?: number | null;
  readonly gamemode?: string | null;
  readonly isSpectator?: boolean;
}

export interface McPerceptionTickInput {
  readonly entityId: string;
  /** 可选隔离键，默认使用 `entityId`。 */
  readonly scopeKey?: string;
  readonly vitals: BodyVitals;
  readonly observed: readonly unknown[];
  readonly extras?: McEnvironmentExtras | null;
  /** 可选背包中仍存在残血（剩余耐久 <= 5）的工具英文名集合，用于区分换手 vs 真碎裂。 */
  readonly wornToolNamesInInventory?: ReadonlySet<string>;
  /** 可选最近 5 秒内是否有打开/操作容器，用于过滤存箱误报工具损坏。 */
  readonly recentContainerInteraction?: boolean;
  /** 可选跳过内部状态槽计算（由外层自行渲染状态槽时避免冗余构建）。 */
  readonly skipSlots?: boolean;
  readonly nowMs: number;
  readonly occurredAt: string;
  readonly nextId?: (prefix: string) => string;
}

export interface McPerceptionTickOutput {
  readonly sceneSlot: McStateSlotUpdate | null;
  readonly vitalsSlot: McStateSlotUpdate | null;
  readonly narratives: readonly McNarrativeEvent[];
}

export interface McReflexNarrativeInput {
  readonly entityId: string;
  readonly scopeKey?: string;
  readonly channelId: string;
  readonly candidateId: string;
  readonly sourceClass: string;
  readonly trigger: 'scheduled' | 'damaged';
  readonly executed: boolean;
  readonly outcome: string | null;
  readonly retreatedDistance?: number | null;
  readonly damageType?: string | null;
  readonly sourceName?: string | null;
  readonly directSourceName?: string | null;
  readonly nowMs: number;
  readonly occurredAt: string;
  readonly nextId?: (prefix: string) => string;
}

export interface McActivityNarrativeInput {
  readonly entityId: string;
  readonly scopeKey?: string;
  readonly behaviorName: string;
  readonly state: string;
  readonly output: Json;
  readonly nowMs: number;
  readonly occurredAt: string;
  readonly nextId?: (prefix: string) => string;
  readonly bypassCooldown?: boolean;
}

interface TrackedPlayerState {
  displayName: string;
  lastDistance: number;
  wasClose: boolean;
  lastSeenMs: number;
}

interface TrackedHeldItem {
  readonly name: string;
  readonly durabilityUsed: number | null;
  readonly maxDurability: number | null;
}

interface BodyNarrativeState {
  lastHealth: number | null;
  lowHealthNotified: boolean;
  lastHeldItem: TrackedHeldItem | null;
  wasNightOrDusk: boolean | null;
  daysSinceLastSleep: number;
  sleptInCycle: boolean;
  readonly trackedPlayers: Map<string, TrackedPlayerState>;
  readonly cooldownUntil: Partial<Record<McNarrativeCategory, number>>;
}

function createBodyState(): BodyNarrativeState {
  return {
    lastHealth: null,
    lowHealthNotified: false,
    lastHeldItem: null,
    wasNightOrDusk: null,
    daysSinceLastSleep: 0,
    sleptInCycle: false,
    trackedPlayers: new Map(),
    cooldownUntil: {},
  };
}

/** 清除控制字符、MC 颜色代码字符及 Bidi 方向控制符，并将换行折叠为空格。 */
export function sanitizeMcSingleLineText(raw: string): string {
  return raw
    .replace(/\r?\n/g, ' ')
    .replace(/[\x00-\x1f\x7f\u0080-\u009f\u00a7\u200e-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 按 Unicode 码点安全裁剪单行文本（超长加 `…`，绝不撕裂代理对）。 */
export function clampMcCodepoints(raw: string, maxCodepoints: number): string {
  const clean = sanitizeMcSingleLineText(raw);
  const cps = [...clean];
  if (cps.length <= maxCodepoints) return clean;
  if (maxCodepoints <= 1) return cps.slice(0, Math.max(0, maxCodepoints)).join('');
  return `${cps.slice(0, maxCodepoints - 1).join('')}…`;
}

function clampUtf8Bytes(text: string, maxBytes: number): string {
  return clampSlotText(text, maxBytes, 200);
}

/** 按 UTF-8 字节上限与 Unicode 码点上限安全裁剪槽位文本。 */
function clampSlotText(text: string, maxBytes: number, maxCodepoints = 200): string {
  const clean = sanitizeMcSingleLineText(text);
  const codepoints = [...clean];
  if (codepoints.length <= maxCodepoints && Buffer.byteLength(clean, 'utf8') <= maxBytes) {
    return clean;
  }
  const ellipsis = '…';
  const byteLimit = maxBytes - Buffer.byteLength(ellipsis, 'utf8');
  const cpLimit = Math.max(1, maxCodepoints - 1);
  let usedBytes = 0;
  let usedCp = 0;
  let out = '';
  for (const ch of codepoints) {
    if (usedCp >= cpLimit) break;
    const b = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + b > byteLimit) break;
    out += ch;
    usedBytes += b;
    usedCp += 1;
  }
  return `${out}${ellipsis}`;
}

const TOOL_LABEL_CN: Readonly<Record<string, string>> = {
  wooden_pickaxe: '木镐',
  stone_pickaxe: '石镐',
  iron_pickaxe: '铁镐',
  diamond_pickaxe: '钻镐',
  netherite_pickaxe: '合金镐',
  golden_pickaxe: '金镐',
  wooden_axe: '木斧',
  stone_axe: '石斧',
  iron_axe: '铁斧',
  diamond_axe: '钻斧',
  netherite_axe: '合金斧',
  golden_axe: '金斧',
  wooden_shovel: '木铲',
  stone_shovel: '石铲',
  iron_shovel: '铁铲',
  diamond_shovel: '钻铲',
  netherite_shovel: '合金铲',
  golden_shovel: '金铲',
  wooden_hoe: '木锄',
  stone_hoe: '石锄',
  iron_hoe: '铁锄',
  diamond_hoe: '钻锄',
  netherite_hoe: '合金锄',
  golden_hoe: '金锄',
  wooden_sword: '木剑',
  stone_sword: '石剑',
  iron_sword: '铁剑',
  diamond_sword: '钻剑',
  netherite_sword: '合金剑',
  golden_sword: '金剑',
  shears: '剪刀',
};

const WOOD_LABEL_CN: Readonly<Record<string, string>> = {
  oak: '橡木',
  spruce: '云杉',
  birch: '白桦',
  jungle: '丛林',
  acacia: '金合欢',
  dark_oak: '深色橡木',
  mangrove: '红树',
  cherry: '樱花',
  bamboo: '竹',
  crimson: '绯红',
  warped: '诡异',
  pale_oak: '苍白橡木',
};

const COLOR_LABEL_CN: Readonly<Record<string, string>> = {
  white: '白色',
  light_gray: '淡灰色',
  gray: '灰色',
  black: '黑色',
  brown: '棕色',
  red: '红色',
  orange: '橙色',
  yellow: '黄色',
  lime: '黄绿色',
  green: '绿色',
  cyan: '青色',
  light_blue: '淡蓝色',
  blue: '蓝色',
  purple: '紫色',
  magenta: '品红色',
  pink: '粉色',
};

const EQUIP_MATERIAL_CN: Readonly<Record<string, string>> = {
  wooden: '木',
  stone: '石',
  iron: '铁',
  golden: '金',
  diamond: '钻石',
  netherite: '下界合金',
  leather: '皮革',
  chainmail: '锁链',
  turtle: '海龟',
};

const MC_ENTITY_LABEL_CN: Readonly<Record<string, string>> = {
  zombie: '僵尸',
  husk: '尸壳',
  drowned: '溺尸',
  zombie_villager: '僵尸村民',
  skeleton: '骷髅',
  stray: '流浪者',
  bogged: '沼骸',
  wither_skeleton: '凋灵骷髅',
  creeper: '苦力怕',
  spider: '蜘蛛',
  cave_spider: '洞穴蜘蛛',
  enderman: '末影人',
  witch: '女巫',
  slime: '史莱姆',
  magma_cube: '岩浆怪',
  phantom: '幻翼',
  pillager: '掠夺者',
  vindicator: '卫道士',
  evoker: '唤魔者',
  ravager: '劫掠兽',
  blaze: '烈焰人',
  ghast: '恶魂',
  warden: '监守者',
  breeze: '旋风人',
  silverfish: '蠹虫',
  endermite: '末影螨',
  hoglin: '疣猪兽',
  zoglin: '僵尸疣猪兽',
  piglin: '猪灵',
  piglin_brute: '猪灵蛮兵',
  zombified_piglin: '僵尸猪灵',
  wither: '凋灵',
  ender_dragon: '末影龙',
  end_crystal: '末地水晶',
  fireball: '恶魂火球',
  dragon_fireball: '末影龙火球',
  wither_skull: '凋灵之首',
  guardian: '守卫者',
  elder_guardian: '远古守卫者',
  shulker: '潜影贝',
  vex: '恼鬼',
  cow: '牛',
  pig: '猪',
  sheep: '羊',
  chicken: '鸡',
  rabbit: '兔子',
  armadillo: '犰狳',
  sniffer: '嗅探兽',
  camel: '骆驼',
  frog: '青蛙',
  tadpole: '蝌蚪',
  cod: '鳕鱼',
  salmon: '鲑鱼',
  tropical_fish: '热带鱼',
  pufferfish: '河豚',
  squid: '鱿鱼',
  glow_squid: '发光鱿鱼',
  wolf: '狼',
  cat: '猫',
  ocelot: '豹猫',
  fox: '狐狸',
  horse: '马',
  donkey: '驴',
  mule: '骡',
  llama: '羊驼',
  goat: '山羊',
  bee: '蜜蜂',
  axolotl: '美西螈',
  dolphin: '海豚',
  turtle: '海龟',
  villager: '村民',
  wandering_trader: '流浪商人',
  iron_golem: '铁傀儡',
  snow_golem: '雪傀儡',
  mooshroom: '哞菇',
  panda: '熊猫',
  polar_bear: '北极熊',
  strider: '炽足兽',
  bat: '蝙蝠',
  parrot: '鹦鹉',
  allay: '悦灵',
  boat: '小船',
  chest_boat: '运输船',
  minecart: '矿车',
  chest_minecart: '运输矿车',
  hopper_minecart: '漏斗矿车',
  furnace_minecart: '动力矿车',
  tnt_minecart: 'TNT矿车',
  tnt: '点燃的TNT',
  armor_stand: '盔甲架',
  item_frame: '物品展示框',
  glow_item_frame: '荧光物品展示框',
  painting: '画',
  experience_orb: '经验球',
  arrow: '箭',
  trident: '三叉戟',
  wind_charge: '风弹',
};

const MC_COMMON_LABEL_CN: Readonly<Record<string, string>> = {
  // 基础地形与自然方块
  stone: '石头',
  cobblestone: '圆石',
  mossy_cobblestone: '苔石',
  smooth_stone: '平滑石头',
  stone_bricks: '石砖',
  mossy_stone_bricks: '苔石砖',
  cracked_stone_bricks: '裂纹石砖',
  deepslate: '深板岩',
  cobbled_deepslate: '深板岩圆石',
  granite: '花岗岩',
  diorite: '闪长岩',
  andesite: '安山岩',
  tuff: '凝灰岩',
  calcite: '方解石',
  dirt: '泥土',
  grass_block: '草方块',
  coarse_dirt: '砂土',
  rooted_dirt: '缠根泥土',
  podzol: '灰化土',
  mycelium: '菌丝体',
  mud: '泥巴',
  farmland: '耕地',
  dirt_path: '草径',
  sand: '沙子',
  red_sand: '红沙',
  sandstone: '砂岩',
  red_sandstone: '红砂岩',
  gravel: '沙砾',
  clay: '黏土块',
  clay_ball: '黏土球',
  snow: '雪',
  snow_block: '雪块',
  snowball: '雪球',
  powder_snow: '细雪',
  ice: '冰',
  packed_ice: '浮冰',
  blue_ice: '蓝冰',
  obsidian: '黑曜石',
  crying_obsidian: '哭泣的黑曜石',
  bedrock: '基岩',
  netherrack: '下界岩',
  blackstone: '黑石',
  basalt: '玄武岩',
  soul_sand: '灵魂沙',
  soul_soil: '灵魂土',
  end_stone: '末地石',
  short_grass: '草',
  tall_grass: '高草丛',
  grass: '草',
  fern: '蕨',
  large_fern: '大型蕨',
  dead_bush: '枯萎的灌木',
  vine: '藤蔓',
  lily_pad: '睡莲',
  sugar_cane: '甘蔗',
  bamboo: '竹子',
  kelp: '海带',
  dried_kelp: '干海带',
  cactus: '仙人掌',
  brown_mushroom: '棕色蘑菇',
  red_mushroom: '红色蘑菇',
  dandelion: '蒲公英',
  poppy: '虞美人',
  // 矿石与矿物原料
  coal_ore: '煤矿石',
  deepslate_coal_ore: '深层煤矿石',
  iron_ore: '铁矿石',
  deepslate_iron_ore: '深层铁矿石',
  copper_ore: '铜矿石',
  deepslate_copper_ore: '深层铜矿石',
  gold_ore: '金矿石',
  deepslate_gold_ore: '深层金矿石',
  diamond_ore: '钻石矿石',
  deepslate_diamond_ore: '深层钻石矿石',
  emerald_ore: '绿宝石矿石',
  deepslate_emerald_ore: '深层绿宝石矿石',
  lapis_ore: '青金石矿石',
  deepslate_lapis_ore: '深层青金石矿石',
  redstone_ore: '红石矿石',
  deepslate_redstone_ore: '深层红石矿石',
  nether_quartz_ore: '下界石英矿石',
  nether_gold_ore: '下界金矿石',
  ancient_debris: '远古残骸',
  coal: '煤炭',
  charcoal: '木炭',
  coal_block: '煤炭块',
  raw_iron: '粗铁',
  raw_gold: '粗金',
  raw_copper: '粗铜',
  iron_ingot: '铁锭',
  gold_ingot: '金锭',
  copper_ingot: '铜锭',
  netherite_ingot: '下界合金锭',
  netherite_scrap: '下界合金碎片',
  iron_nugget: '铁粒',
  gold_nugget: '金粒',
  iron_block: '铁块',
  gold_block: '金块',
  diamond: '钻石',
  diamond_block: '钻石块',
  emerald: '绿宝石',
  lapis_lazuli: '青金石',
  redstone: '红石粉',
  quartz: '下界石英',
  amethyst_shard: '紫水晶碎片',
  // 常用材料与怪物掉落
  stick: '木棍',
  flint: '燧石',
  feather: '羽毛',
  leather: '皮革',
  string: '线',
  bone: '骨头',
  bone_meal: '骨粉',
  gunpowder: '火药',
  slime_ball: '黏液球',
  ender_pearl: '末影珍珠',
  blaze_rod: '烈焰棒',
  spider_eye: '蜘蛛眼',
  rotten_flesh: '腐肉',
  ink_sac: '墨囊',
  glow_ink_sac: '荧光墨囊',
  wool: '羊毛',
  paper: '纸',
  book: '书',
  bowl: '碗',
  brick: '红砖',
  bricks: '红砖块',
  glass: '玻璃',
  glass_pane: '玻璃板',
  // 功能方块与常用道具
  crafting_table: '工作台',
  furnace: '熔炉',
  blast_furnace: '高炉',
  smoker: '烟熏炉',
  chest: '箱子',
  trapped_chest: '陷阱箱',
  barrel: '木桶',
  ender_chest: '末影箱',
  shulker_box: '潜影盒',
  enchanting_table: '附魔台',
  anvil: '铁砧',
  chipped_anvil: '开裂的铁砧',
  damaged_anvil: '损坏的铁砧',
  brewing_stand: '酿造台',
  smithing_table: '锻造台',
  stonecutter: '切石机',
  grindstone: '砂轮',
  cartography_table: '制图台',
  fletching_table: '制箭台',
  loom: '织布机',
  composter: '堆肥桶',
  cauldron: '炼药锅',
  hopper: '漏斗',
  torch: '火把',
  wall_torch: '火把',
  soul_torch: '灵魂火把',
  soul_wall_torch: '灵魂火把',
  redstone_torch: '红石火把',
  lantern: '灯笼',
  soul_lantern: '灵魂灯笼',
  sign: '告示牌',
  wall_sign: '告示牌',
  hanging_sign: '悬挂式告示牌',
  bed: '床',
  ladder: '梯子',
  scaffolding: '脚手架',
  iron_door: '铁门',
  iron_trapdoor: '铁活板门',
  shield: '盾牌',
  elytra: '鞘翅',
  totem_of_undying: '不死图腾',
  trident: '三叉戟',
  mace: '重锤',
  wind_charge: '风弹',
  brush: '刷子',
  bow: '弓',
  crossbow: '弩',
  arrow: '箭',
  fishing_rod: '钓鱼竿',
  flint_and_steel: '打火石',
  bucket: '铁桶',
  water_bucket: '水桶',
  lava_bucket: '岩浆桶',
  milk_bucket: '奶桶',
  compass: '指南针',
  clock: '时钟',
  spyglass: '望远镜',
  lead: '拴绳',
  name_tag: '命名牌',
  saddle: '鞍',
  campfire: '营火',
  soul_campfire: '灵魂营火',
  // 食物与农作物
  cooked_beef: '熟牛肉',
  beef: '生牛肉',
  cooked_porkchop: '熟猪排',
  porkchop: '生猪排',
  cooked_chicken: '熟鸡肉',
  chicken: '生鸡肉',
  cooked_mutton: '熟羊肉',
  mutton: '生羊肉',
  cooked_rabbit: '熟兔肉',
  rabbit: '生兔肉',
  cooked_cod: '熟鳕鱼',
  cod: '生鳕鱼',
  cooked_salmon: '熟鲑鱼',
  salmon: '生鲑鱼',
  tropical_fish: '热带鱼',
  pufferfish: '河豚',
  bread: '面包',
  wheat: '小麦',
  wheat_seeds: '小麦种子',
  baked_potato: '烤马铃薯',
  potato: '马铃薯',
  potatoes: '马铃薯',
  poisonous_potato: '毒马铃薯',
  carrot: '胡萝卜',
  carrots: '胡萝卜',
  golden_carrot: '金胡萝卜',
  apple: '苹果',
  golden_apple: '金苹果',
  enchanted_golden_apple: '附魔金苹果',
  melon_slice: '西瓜片',
  melon: '西瓜',
  melon_seeds: '西瓜种子',
  pumpkin: '南瓜',
  carved_pumpkin: '雕刻南瓜',
  jack_o_lantern: '南瓜灯',
  pumpkin_seeds: '南瓜种子',
  pumpkin_pie: '南瓜派',
  sweet_berries: '甜浆果',
  sweet_berry_bush: '甜浆果丛',
  nether_wart: '下界疣',
  glow_berries: '发光浆果',
  cookie: '曲奇',
  cake: '蛋糕',
  beetroot: '甜菜根',
  beetroots: '甜菜',
  beetroot_seeds: '甜菜种子',
  beetroot_soup: '甜菜汤',
  mushroom_stew: '蘑菇煲',
  suspicious_stew: '谜之炖菜',
  egg: '鸡蛋',
  sugar: '糖',
  honey_bottle: '蜂蜜瓶',
  hay_block: '干草块',
  bamboo_block: '竹块',
  stripped_bamboo_block: '去皮竹块',
  bamboo_mosaic: '竹马赛克',
  wooden_door: '木门',
  terracotta: '陶瓦',
};

const WOOD_SUFFIX_CN: ReadonlyArray<readonly [string, string]> = [
  ['_wall_hanging_sign', '墙上悬挂式告示牌'],
  ['_hanging_sign', '悬挂式告示牌'],
  ['_pressure_plate', '压力板'],
  ['_chest_boat', '运输船'],
  ['_fence_gate', '栅栏门'],
  ['_trapdoor', '活板门'],
  ['_wall_sign', '告示牌'],
  ['_sapling', '树苗'],
  ['_planks', '木板'],
  ['_leaves', '树叶'],
  ['_stairs', '楼梯'],
  ['_button', '按钮'],
  ['_fence', '栅栏'],
  ['_slab', '台阶'],
  ['_door', '门'],
  ['_boat', '小船'],
  ['_sign', '告示牌'],
  ['_hyphae', '菌核'],
  ['_stem', '菌柄'],
  ['_wood', '木'],
  ['_log', '原木'],
];

const COLOR_SUFFIX_CN: ReadonlyArray<readonly [string, string]> = [
  ['_stained_glass_pane', '染色玻璃板'],
  ['_glazed_terracotta', '带釉陶瓦'],
  ['_concrete_powder', '混凝土粉末'],
  ['_stained_glass', '染色玻璃'],
  ['_shulker_box', '潜影盒'],
  ['_wall_banner', '旗帜'],
  ['_terracotta', '陶瓦'],
  ['_concrete', '混凝土'],
  ['_carpet', '地毯'],
  ['_banner', '旗帜'],
  ['_wool', '羊毛'],
  ['_bed', '床'],
];

const EQUIP_SUFFIX_CN: ReadonlyArray<readonly [string, string]> = [
  ['_horse_armor', '马铠'],
  ['_chestplate', '胸甲'],
  ['_leggings', '护腿'],
  ['_pickaxe', '镐'],
  ['_helmet', '头盔'],
  ['_shovel', '铲'],
  ['_boots', '靴子'],
  ['_sword', '剑'],
  ['_axe', '斧'],
  ['_hoe', '锄'],
];

function ownRecordValue(table: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function formatMcCompoundSuffixName(n: string): string | null {
  const strippedPrefix = n.startsWith('stripped_') ? '去皮' : '';
  const woodStem = strippedPrefix !== '' ? n.slice('stripped_'.length) : n;
  for (const [suffix, suffixLabel] of WOOD_SUFFIX_CN) {
    if (woodStem.endsWith(suffix)) {
      const woodKey = woodStem.slice(0, -suffix.length);
      const woodLabel = ownRecordValue(WOOD_LABEL_CN, woodKey);
      if (woodLabel !== undefined) {
        return `${strippedPrefix}${woodLabel}${suffixLabel}`;
      }
    }
  }

  for (const [suffix, suffixLabel] of COLOR_SUFFIX_CN) {
    if (n.endsWith(suffix)) {
      const colorKey = n.slice(0, -suffix.length);
      const colorLabel = ownRecordValue(COLOR_LABEL_CN, colorKey);
      if (colorLabel !== undefined) {
        return `${colorLabel}${suffixLabel}`;
      }
    }
  }

  for (const [suffix, suffixLabel] of EQUIP_SUFFIX_CN) {
    if (n.endsWith(suffix)) {
      const matKey = n.slice(0, -suffix.length);
      const matLabel = ownRecordValue(EQUIP_MATERIAL_CN, matKey);
      if (matLabel !== undefined) {
        return `${matLabel}${suffixLabel}`;
      }
    }
  }
  return null;
}

/** 将 Minecraft 物品 / 方块 / 生物注册名转为自然可读中文名称（绝不原样泄漏 `spruce_log` 等下划线 ID）。 */
export function formatMcReadableName(
  rawName: string | null | undefined,
  kind: 'auto' | 'item' | 'block' | 'entity' = 'auto',
): string {
  const unknownFallback = kind === 'entity' ? '未知生物' : '未知物品';
  if (typeof rawName !== 'string') return unknownFallback;
  const trimmed = sanitizeMcSingleLineText(rawName);
  if (trimmed === '') return unknownFallback;
  const noNs = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1).trim() : trimmed;
  if (noNs === '') return unknownFallback;
  const n = noNs.toLowerCase().replace(/[\s-]+/g, '_');

  const entityHit = kind === 'entity' ? ownRecordValue(MC_ENTITY_LABEL_CN, n) : undefined;
  if (entityHit !== undefined) return entityHit;

  const toolHit = ownRecordValue(TOOL_LABEL_CN, n);
  if (toolHit !== undefined) return toolHit;

  const commonHit = ownRecordValue(MC_COMMON_LABEL_CN, n);
  if (commonHit !== undefined) return commonHit;

  const anyEntityHit = ownRecordValue(MC_ENTITY_LABEL_CN, n);
  if (anyEntityHit !== undefined) return anyEntityHit;

  const compoundHit = formatMcCompoundSuffixName(n);
  if (compoundHit !== null) return compoundHit;

  return sanitizeMcSingleLineText(noNs.includes('_') ? noNs.replace(/_/g, ' ') : noNs);
}

const MC_CN_ITEM_ALIASES: Readonly<Record<string, string>> = {
  土豆: 'potato',
  烤土豆: 'baked_potato',
  熟土豆: 'baked_potato',
  生猪排: 'porkchop',
  烤猪排: 'cooked_porkchop',
  熟猪排: 'cooked_porkchop',
  生牛肉: 'beef',
  牛排: 'cooked_beef',
  熟牛肉: 'cooked_beef',
  生羊肉: 'mutton',
  熟羊肉: 'cooked_mutton',
  生鸡肉: 'chicken',
  熟鸡肉: 'cooked_chicken',
  生鳕鱼: 'cod',
  烤鳕鱼: 'cooked_cod',
  熟鳕鱼: 'cooked_cod',
  生三文鱼: 'salmon',
  熟三文鱼: 'cooked_salmon',
  烤三文鱼: 'cooked_salmon',
  熏三文鱼: 'cooked_salmon',
  粗铁矿: 'raw_iron',
  原铁: 'raw_iron',
  粗铜矿: 'raw_copper',
  粗金矿: 'raw_gold',
  煤: 'coal',
  原石: 'cobblestone',
  红砖: 'brick',
  红砖块: 'bricks',
  砖块: 'bricks',
  火把: 'torch',
  木棍: 'stick',
  盾: 'shield',
  蜘蛛线: 'string',
  线: 'string',
  木头: 'oak_log',
  原木: 'oak_log',
  木板: 'oak_planks',
  橡木板: 'oak_planks',
  白桦木: 'birch_planks',
  白桦木板: 'birch_planks',
  白桦板: 'birch_planks',
  云杉木板: 'spruce_planks',
  云杉板: 'spruce_planks',
  丛林木板: 'jungle_planks',
  金合欢木板: 'acacia_planks',
  深色橡木木板: 'dark_oak_planks',
  深色橡木板: 'dark_oak_planks',
  樱花木板: 'cherry_planks',
  竹板: 'bamboo_planks',
};

let cachedReverseItemLabelMap: Map<string, string> | null = null;

function getReverseItemLabelMap(): Map<string, string> {
  if (cachedReverseItemLabelMap !== null) return cachedReverseItemLabelMap;
  const map = new Map<string, string>();
  for (const [cn, id] of Object.entries(MC_CN_ITEM_ALIASES)) {
    map.set(cn, id);
  }
  for (const [id, cn] of Object.entries(TOOL_LABEL_CN)) {
    if (!map.has(cn)) map.set(cn, id);
  }
  for (const [id, cn] of Object.entries(MC_COMMON_LABEL_CN)) {
    if (!map.has(cn)) map.set(cn, id);
  }
  cachedReverseItemLabelMap = map;
  return map;
}

/**
 * 将中文物品/方块常用名（如「白桦木板」「烤马铃薯」「去皮白桦原木」）反查为标准 MC 英文注册名。
 * 已是标准英文 ID 时原样规范化返回；无法匹配时返回 `null`。
 */
export function resolveMcReadableItemId(rawName: string | null | undefined): string | null {
  if (typeof rawName !== 'string') return null;
  const trimmed = sanitizeMcSingleLineText(rawName).trim();
  if (trimmed === '') return null;
  const noNs = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1).trim() : trimmed;
  if (noNs === '') return null;
  if (/^[a-z0-9_ -]+$/i.test(noNs)) {
    return noNs.toLowerCase().replace(/[\s-]+/g, '_');
  }

  const direct = getReverseItemLabelMap().get(noNs);
  if (direct !== undefined) return direct;

  // 反向匹配木材复合名（支持「去皮」前缀，如「去皮白桦原木」「白桦木板」「云杉木楼梯」）
  const stripped = noNs.startsWith('去皮');
  const woodBody = stripped ? noNs.slice(2) : noNs;
  for (const [suffixId, suffixCn] of WOOD_SUFFIX_CN) {
    if (!woodBody.endsWith(suffixCn)) continue;
    const prefixCn = woodBody.slice(0, -suffixCn.length);
    for (const [woodId, woodCn] of Object.entries(WOOD_LABEL_CN)) {
      if (prefixCn === woodCn || (woodCn.endsWith('木') && prefixCn === woodCn.slice(0, -1))) {
        return `${stripped ? 'stripped_' : ''}${woodId}${suffixId}`;
      }
    }
  }

  // 反向匹配染色方块复合名（如「白色床」「淡灰色羊毛」）
  for (const [suffixId, suffixCn] of COLOR_SUFFIX_CN) {
    if (!noNs.endsWith(suffixCn)) continue;
    const prefixCn = noNs.slice(0, -suffixCn.length);
    for (const [colorId, colorCn] of Object.entries(COLOR_LABEL_CN)) {
      if (prefixCn === colorCn || (colorCn.endsWith('色') && prefixCn === colorCn.slice(0, -1))) {
        return `${colorId}${suffixId}`;
      }
    }
  }

  // 反向匹配装备工具复合名（如「铁头盔」「钻石镐」）
  for (const [suffixId, suffixCn] of EQUIP_SUFFIX_CN) {
    if (!noNs.endsWith(suffixCn)) continue;
    const prefixCn = noNs.slice(0, -suffixCn.length);
    for (const [matId, matCn] of Object.entries(EQUIP_MATERIAL_CN)) {
      if (prefixCn === matCn) {
        return `${matId}${suffixId}`;
      }
    }
  }

  return null;
}

const BEHAVIOR_LABEL_CN: Readonly<Record<string, string>> = {
  accompany: '伴随跟随',
  gather: '采集资源',
  guard: '巡守警戒',
  forage: '外出觅食采收',
  scout: '探索侦察',
  follow_player: '跟随玩家',
  approach_player: '靠近玩家',
  mine_visible_block: '挖掘可见方块',
  look_around: '环顾四周',
  place_utility: '放置功能方块',
  place_torches: '插火把照明',
  equip_item: '切换装备',
  craft_item: '合成物品',
  ensure_tools: '制作或升级工具',
  collect_drops: '拾取地面掉落物',
  goto_position: '前往指定坐标',
  drop_to_player: '递交物品给玩家',
  sleep_in_bed: '寻床入睡',
  store_or_fetch_chest: '存取箱子',
  smelt_item: '熔炉烧炼',
  use_anvil: '使用铁砧',
  eat_food: '进食补充',
  build_temp_shelter: '搭建临时庇护所',
  place_blocks: '批量放置方块',
  build_blueprint: '按蓝图施工',
  dig_blocks: '精准挖掘方块',
  interact_block: '交互方块或题写告示牌',
  use_item_on_block: '持物作用于方块',
  interact_entity: '与生物互动',
  hunt_animal: '追猎野生动物',
  fight_hostile: '主动迎击敌对生物',
  harvest_crops: '收割作物或浆果',
  move_direction: '定向行进',
  run_sequence: '执行原子动作序列',
  ride_vehicle: '乘船/骑乘载具',
  fish: '河边钓鱼',
  snuggle_player: '低头贴贴',
  use_item: '使用手持物品',
  decorate_wall: '挂墙装饰与展示',
  trade_villager: '与村民交易',
  use_workstation: '使用功能工作站',
  write_book: '书写与阅读书籍',
  idle: '原地停驻',
};

const CN_KEYWORD_ALIASES: Readonly<Record<string, readonly string[]>> = {
  钻石镐: ['diamond_pickaxe'],
  钻石剑: ['diamond_sword'],
  钻石斧: ['diamond_axe'],
  钻石铲: ['diamond_shovel'],
  钻石锄: ['diamond_hoe'],
  下界合金镐: ['netherite_pickaxe'],
  下界合金剑: ['netherite_sword'],
  下界合金斧: ['netherite_axe'],
  下界合金铲: ['netherite_shovel'],
  下界合金锄: ['netherite_hoe'],
  铁镐: ['iron_pickaxe'],
  石镐: ['stone_pickaxe'],
  木镐: ['wooden_pickaxe'],
};

/**
 * 按中文关键词反查已知的 Minecraft 物品/生物 ID，供只读游戏百科模糊匹配。
 */
export function findMcIdsByCnKeyword(keyword: string): readonly string[] {
  const kw = sanitizeMcSingleLineText(keyword).toLowerCase().replace(/\s+/g, '');
  if (kw === '') return [];
  const exactHits: string[] = [];
  const fuzzyHits: string[] = [];
  const seen = new Set<string>();
  const pushHit = (id: string, exact: boolean): void => {
    if (seen.has(id)) return;
    seen.add(id);
    if (exact) exactHits.push(id);
    else fuzzyHits.push(id);
  };
  for (const [alias, ids] of Object.entries(CN_KEYWORD_ALIASES)) {
    if (kw === alias || kw.includes(alias) || alias.includes(kw)) {
      for (const id of ids) {
        pushHit(id, kw === alias);
      }
    }
  }
  const scanTable = (table: Readonly<Record<string, string>>, fuzzyCap: number): void => {
    let addedFuzzy = 0;
    for (const [id, label] of Object.entries(table)) {
      const cleanLabel = label.toLowerCase();
      if (cleanLabel === '') continue;
      if (cleanLabel === kw) {
        pushHit(id, true);
      } else if (cleanLabel.includes(kw) || kw.includes(cleanLabel)) {
        if (addedFuzzy < fuzzyCap) {
          const prevSize = seen.size;
          pushHit(id, false);
          if (seen.size > prevSize) addedFuzzy += 1;
        }
      }
    }
  };
  scanTable(TOOL_LABEL_CN, 8);
  scanTable(MC_COMMON_LABEL_CN, 16);
  scanTable(MC_ENTITY_LABEL_CN, 6);
  return [...exactHits, ...fuzzyHits].slice(0, 28);
}

/** 将内部行为/模式脚本名转为人类可读中文行动描述。 */
export function formatMcBehaviorLabel(behaviorName: string | null | undefined): string {
  if (typeof behaviorName !== 'string') return '当前行动';
  const trimmed = sanitizeMcSingleLineText(behaviorName);
  if (trimmed === '') return '当前行动';
  const key = trimmed.toLowerCase().replace(/-/g, '_');
  const behaviorHit = ownRecordValue(BEHAVIOR_LABEL_CN, key);
  if (behaviorHit !== undefined) {
    return behaviorHit;
  }
  return trimmed.includes('_') ? trimmed.replace(/_/g, ' ') : trimmed;
}

const OUTCOME_REASON_CN: Readonly<Record<string, string>> = {
  pickup_blocked: '走到掉落物旁但没捡起来，可能背包满或被挡住了',
  out_of_autonomy_radius: '目标超出了当前设定的活动范围上限',
  protected_player_structure: '目标属于受保护的玩家建筑或容器，已避开以免破坏',
  mode_stuck: '连续一段时间没能前进推进，已先停下',
  no_path: '前方路被挡住了，暂时找不到走过去的路线',
  path_timeout: '寻路耗时过长暂时没走到',
  step_timeout: '移动单步推进超时，暂时没能继续往前走',
  obstacle_in_path: '前方路径上被障碍挡住了，暂时过不去',
  iron_door_blocked: '前方被无法手动推开的铁门挡住了',
  fence_gate_blocked: '目标位于围栏或栅栏门内，常规寻路默认不经过围栏（如需明确进入请传 allowFenceGates: true 或先用 interact_block 开门）',
  inventory_full: '背包装满了',
  inventory_low: '背包空位不够了',
  no_drops_nearby: '附近地上没有可拾取的掉落物',
  hostile_nearby: '附近有危险生物，已先避让',
  all_collected: '附近掉落物都捡完啦',
  arrived: '已经到达指定位置',
  completed: '已经完成',
  timeout: '耗时过长暂时停下了',
  aborted: '已按新安排停下',
  halted: '收到急停指令已停下',
  'kernel-halt': '收到系统急停指令已停下',
  'entity-paused': '角色处于暂停状态，暂不行动',
  emergency: '遇到紧急状况，已立即停下',
  interrupted: '行动已被新的指令打断',
  stopped: '已按安排停下',
  cancelled: '这次安排已取消',
  disposed: '连接会话已结束',
  invalidated: '目标已失效或不在了',
  'manual-stop': '已按安排停下',
  'manual-stop:include-mode': '已按安排停下休息',
  'mode-idle': '已切回原地停驻',
  'mode-switch': '已切换其他安排',
  'preempted-by-task': '先去处理临时事务了',
  replaced: '已替换为新安排',
  outcome_unknown: '结果还不确定，需要再核对一下现场或背包',
  insufficient_tool_tier:
    '手头工具等级还不够，需要更高一阶的工具（若仅为打通道路或脱困，带 ignoreDanger: true 可强行徒手破开，不会掉落物品且耗时较长）',
  missing_ingredients: '手头材料还不够',
  missing_materials: '手头材料还不够',
  needs_crafting_table: '需要靠近工作台才能制作',
  place_table_failed: '没能顺利把工作台放下来',
  cannot_reach_crafting_table: '暂时靠不到旁边的工作台',
  craft_timeout: '合成时背包同步超时（并非没有合成能力，稍后重试即可）',
  craft_result_not_in_inventory: '合成产物还没来得及进包（并非没有合成能力，可以再确认或重试）',
  craft_previous_in_flight: '上一次合成还没收尾完成，稍等再试即可',
  craft_failed: '这次合成暂时没能成功',
  ensure_tools_failed: '这次制作或升级工具没能成功',
  no_bed_found: '附近没找到空闲的床',
  explosive_bed_dimension: '当前维度不能睡觉，躺上去会炸床',
  not_night_or_thunderstorm: '现在既不是夜晚也不是雷暴，还睡不了',
  monsters_nearby: '附近还有敌对生物在徘徊，暂不能安心入睡',
  bed_occupied: '附近的床铺已经被占用了',
  bed_too_far: '床铺离得太远或路被挡住了',
  item_not_in_inventory: '背包里暂时没有这件物品',
  invalid_item_name: '物品名称无效',
  invalid_drop_count: '递交数量无效',
  invalid_position: '目标坐标无效',
  player_not_found: '附近暂时看不到那位玩家',
  player_moved_too_far: '走近时对方已经走远了',
  toss_primitive_unavailable: '当前暂无法把物品丢出',
  no_safe_food: '背包里暂无可安全食用的食物',
  not_edible: '这个物品不能吃',
  eat_timeout: '进食耗时超时未完成',
  consume_unavailable: '当前环境暂不支持直接进食',
  target_lost: '目标脱离视线没追上',
  no_more_targets: '附近没有更多可采集的目标了',
  no_target_block: '附近暂时没找到目标方块',
  dig_failed: '目标方块暂未能成功采下',
  move_failed: '没能顺利走到目标旁边',
  unreachable: '目标位置暂时走不过去',
  recovering: '正在小幅退步脱困',
  protected_livestock: '那是圈养或棚内的家畜，不能动手狩猎',
  protected_ownership: '那只动物带有名字、拴绳或驯服标记，受保护不能狩猎',
  not_wild_food_animal: '目标不在可狩猎的野外食用动物范围内',
  no_huntable_animal: '附近没有符合安全条件的可狩猎野外食用动物',
  no_food_source_nearby: '附近巡查后暂未发现成熟作物或可猎野生动物',
  creeper_nearby: '附近有苦力怕出没，为安全起见先中止行动',
  low_health: '当前生命值偏低，先注意安全暂不外出狩猎',
  player_structure_nearby: '附近有玩家的建筑或设施，不能在这里挖洞或加盖建筑',
  insufficient_shelter_materials: '背包里的建筑方块或木门材料还不够搭起临时小屋',
  no_safe_shelter_spot: '周围暂时没找到平整安全的建屋空地',
  cannot_enter_hut: '小屋搭好后暂时没能走进去关门',
  shelter_incomplete: '临时小屋的墙体或屋顶未能完整封顶',
  burrow_incomplete: '山壁洞穴没能顺利挖出足够空间',
  burrow_not_sheltered: '山壁洞穴未能完全遮风挡雨',
  cannot_enter_burrow: '挖好洞穴后暂时没能走进洞内关门',
  cannot_reach_burrow: '暂时走不到选定的山壁位置',
  place_door_failed: '木门暂时没能在门口安放上去',
  unloaded_enclosure_unknown: '附近有未加载区块，无法确认那只动物是否在围栏内',
  unloaded_terrain: '附近边界区块尚未加载完整，暂不动手施工',
  protected_zone: '目标位于受保护的庇护所或建造区域内，已避开以免破坏',
  functional_anchor: '目标属于功能设施或其支撑方块，已避开以免损坏',
  artificial_building: '目标属于人工建筑结构，已避开以免破坏',
  footing_support: '那是脚下正在站立的支撑方块，不能挖掉以免坠落',
  footing_protected: '那是脚下正在站立的支撑方块，不能挖掉以免坠落',
  adjacent_fluid: '目标紧邻水体或岩浆存在淹水烫伤风险，已安全避让',
  adjacent_falling: '目标紧邻重力下坠方块存在塌方风险，已安全避让',
  overhead_falling: '目标上方压着沙土或砂砾柱存在塌方风险，已安全避让',
  fragile_ice_path: '常规寻路避开脚下易碎自然冰面，防止破冰落水',
  target_blacklisted: '目标坐标连续几次没能顺利抵达，已先暂时避让换个目标',
  target_not_dry_land: '终点不是可安全站立的干燥地面，已停步等待调整',
  require_dry_land_not_met: '终点尚不在干燥地面上，需要重新规划上岸路线',
  in_water_not_pit: '当前正处于水体中，改用出水登岸逻辑而不是陆地搭高脱坑',
  water_escape_failed: '这次水体脱困暂未顺利登上干燥地面，已停步防溺水',
  unreachable_deep_water: '深水鱼超出触及深度，已跳过以免水面空转',
  unsafe_item_for_block_use: '该物品禁止直接用于方块交互',
  would_entomb_self: '当前放置方案会把自身四周完全封死且未留出口，已拦截防活埋',
  door_requires_ground_level_y: '木门必须放在地面站立层 y，不能叠放于脚下方块上',
  missing_item_name: '缺少目标物品名称',
  invalid_routine_spec: '自组模式规则格式无效',
  missing_torch: '背包里没有火把，需先用木炭或煤炭和木棍合成',
  no_valid_torch_spot: '周围没有合适的固体地面或墙面可插火把',
  no_furnace_found: '附近没有已放置的熔炉（需先合成并放置熔炉）',
  furnace_load_failed: '熔炉装填原料或燃料失败',
  missing_fuel: '背包里没有可用燃料（需煤炭、木炭、木板或原木）',
  no_safe_fuel: '背包里没有安全可用的熔炉燃料（不会燃烧工具、装备或食物）',
  missing_input: '背包里缺少要烧炼的原料物品',
  missing_input_item: '背包里缺少要烧炼的原料物品',
  no_hostile_target: '附近视野内没有可近战迎击的敌对生物',
  creeper_not_melee: '未持近战武器，未对苦力怕发起近战',
  creeper_no_weapon: '未持近战武器',
  creeper_must_flee: '苦力怕接近，近战已中止',
  low_health_retreat: '当前生命值低于迎战安全线，已中止战斗',
  attack_failed: '目标超出近战距离或攻击未命中',
  attack_primitive_unavailable: '当前环境暂不支持近战攻击原语',
  planner_timeout: '路径搜索超时，地形较复杂可先分段移动',
  execution_timeout: '移动执行超时未能抵达目标',
  target_unreachable: '目标位置或实体暂时无法接近',
  no_blocks: '背包里缺少可用的建筑方块',
  missing_material: '背包里缺少所需材料',
  no_safe_lower_ground: '下方附近未找到安全落脚点',
  stairs_blocked: '台阶掘进方向被坚硬或受保护方块挡住',
  stairs_down_blocked: '向下挖掘台阶时前方遇阻或落脚受限',
  stairs_already_clear: '台阶掘进路径本就畅通无需清理',
  already_clear: '目标区域本就畅通无需清理',
  tunnel_blocked: '水平掘进矿道时前方遇阻或无法前移',
  tunnel_already_clear: '水平矿道前方本就畅通无需清理',
  vertical_dig_danger: '垂直直挖（脚底/头顶直挖）属于高风险挖掘，默认拦截，确认执行需带 ignoreDanger: true',
  dropped_into_cavity: '脚底直挖时下方出现空洞发生坠落，已立即中止直挖',
  out_of_reach_no_scaffold: '向上直挖超出触及距离且缺少可用垫脚方块，已停止挖掘',
  water_hazard: '前方遇到水体，为避免淹水已安全停手',
  own_blueprint_roof: '当前位于自家蓝图屋顶或建筑范围内，为避免挖穿自家建筑已安全中止', // 兼容历史日志（dig_blocks 已改为软避让，不再硬中止）
  dig_primitive_unavailable: '当前环境暂不支持挖掘原语',
  furnace_busy_different_input: '熔炉原料槽还占着其它未烧完的原料，没法直接放入不同原料',
  furnace_fuel_slot_occupied: '熔炉燃料槽当前被其它物品占用，没法直接装入燃料',
  incompatible_furnace_type: '当前炉型不支持烧炼这种原料',
  inventory_full_output_blocked: '背包已满，暂时取不出熔炉里的成品',
  unsafe_fuel_rejected: '为了保护工具、装备和食物，拒绝将其当作熔炉燃料',
  not_a_furnace: '目标方块不是熔炉、高炉或烟熏炉',
  cannot_reach_furnace: '暂时走不到目标熔炉旁边',
  furnace_inspect_failed: '没能成功打开熔炉查看槽位',
  furnace_take_failed: '没能顺利从熔炉取出物品',
  furnace_poll_failed: '读取熔炉烧炼进度时失败',
  container_full: '容器已经装满，放不下更多物品',
  item_not_in_chest: '容器里目前没有所需的物品',
  unknown_item: '未识别该物品名称（请用英文物品 ID 或标准中文名）',
  no_repairable_pair: '背包里没有两件同种且无附魔的受损工具可二合一',
  enchanted_tool_repair_blocked: '2×2 二合一会清除附魔，已拒绝合并附魔工具（请用铁砧修复）',
  repair_output_not_ready: '2×2 二合一未收到成品同步，已安全归位原工具',
  repair_unavailable: '当前暂不支持 2×2 二合一修复',
  container_deposit_unavailable: '当前容器窗口暂不支持存入操作',
  container_withdraw_unavailable: '当前容器窗口暂不支持取出操作',
  chest_obstructed: '箱子上方被方块压住打不开',
  no_chest_found: '附近没有找到可用的箱子或木桶',
  not_a_chest: '目标方块不是可用的箱子或木桶',
  cannot_reach_chest: '暂时走不到目标箱子旁边',
  nothing_to_store: '背包里没有需要存入容器的多余物品',
  cannot_reach_utility: '暂时走不到目标设施旁边',
  no_safe_spot_for_table: '附近没有适合放置工作台的安全平地',
  bed_unreachable: '暂时走不到床铺旁边',
  activate_failed: '没能成功操作目标方块',
  use_item_failed: '没能成功对该方块使用物品',
  out_of_reach: '目标位置超出触及距离（过高或被屋檐/墙体挡住），需垫脚手架或绕到外侧接近',
  no_scaffold_blocks: '背包里缺少泥土或圆石等垫脚方块，暂时搭不上去',
  partial_no_scaffold_blocks: '垫脚方块中途用完了，没能继续往上搭',
  ceiling_blocked: '头顶被屋顶或天花板挡住，没法原地向上垫脚手架',
  wrong_block_remaining: '目标格仍被错误的旧方块占据，需要先拆掉再替换',
  insufficient_materials: '背包里缺少蓝图所需的建造材料',
  insufficient_support_materials: '背包里缺少用于临时垫底的廉价支撑方块',
  blueprint_demolished: '该蓝图建筑主体已被大面积拆除，未开启强行重建前暂不动手',
  blueprint_not_found: '没有找到对应的蓝图记录',
  missing_blueprint_id: '没有收到需要施工的蓝图编号',
  blueprint_bridge_unavailable: '当前环境暂不支持蓝图建造桥接',
  blueprint_incomplete: '蓝图仍有部分结构未完成建造',
  scaffolds_remaining: '蓝图周边仍有未拆净的自搭脚手架方块',
  missing_ground_support: '目标位置下方缺少稳固支撑，暂时放不上去',
  missing_water_basin_support: '蓄水池周围缺少完整的围挡或垫底方块',
  missing_hoe: '背包里没有可用的锄头，暂时没法开垦耕地',
  place_failed: '放置蓝图方块时遇阻没能放上',
  other_player_in_way: '有玩家正好站在待放方块格上，已跳过该格继续施工',
  no_fishing_rod: '背包里没有钓鱼竿（需要木棍和线合成）',
  no_water_nearby: '附近没找到开阔水面可以抛竿',
  fishing_bite_timeout: '等了一会儿没等到鱼咬钩，已先收竿',
  bobber_missed_water: '浮漂落在了岸边方块上没进水里，需要挪到更贴近水面的无遮挡河沿再抛竿',
  cannot_reach_water_shore: '没能走到水边安全干地',
  click_window_unavailable: '当前容器窗口暂不支持逐格整理',
  support_place_failed: '放置临时垫底支撑方块时遇阻',
  water_place_failed: '倒水放置水源时遇阻',
  till_failed: '开垦耕地时没能成功',
  use_item_on_block_unavailable: '当前环境暂不支持对方块使用物品',
  interact_entity_unavailable: '当前环境暂不支持对生物实体右键交互',
  nametag_not_renamed: '这块命名牌还没有在铁砧上刻字，请先调用 use_anvil({ mode: "rename", itemName: "name_tag", newName: "想要的名字" }) 消耗 1 级经验改名后再对着生物使用',
  not_an_anvil: '目标方块不是铁砧',
  no_anvil_found: '附近没找到可用铁砧（需先合成或放置铁砧）',
  insufficient_xp: '当前经验等级不足以完成这次铁砧操作',
  anvil_too_expensive: '铁砧提示“过于昂贵”，无法直接操作',
  anvil_output_empty: '铁砧没有生成有效成品，请检查物品组合或目标名称',
  missing_new_name: '铁砧改名需要提供目标名称 newName',
  missing_second_item: '铁砧合并/修复需要提供右格材料 secondItem',
  second_item_not_in_inventory: '背包里没有铁砧右格所需的材料或副物品',
  inventory_full_for_unequip: '背包已满，没法先把穿在身上的装备脱回背包放进铁砧，请先腾出 1 个空位',
  not_equipped: '当前装备栏里并没有穿戴或手持这件物品',
  missing_destination_or_item: '卸下装备请指定槽位（head/torso/legs/feet/off-hand/hand/all）或物品名',
  unequip_unavailable: '当前环境暂不支持卸下装备',
  anvil_name_too_long: '铁砧自定义名称超过 50 字符上限',
  cannot_interact_player: '禁止对真人玩家使用生物交互（递物用 drop_to_player，贴贴用 snuggle_player）',
  entity_too_far: '目标生物距离太远，手够不到',
  entity_not_found: '附近没有找到目标生物',
  hostile_target_blocked: '目标属于敌对生物，默认已拦截交互',
  fixed_base_utility_protected: '固定基地工作站受保护，没法直接拆毁',
  furnace_output_not_empty: '熔炉成品槽里还有成品未取出，暂不直接拆毁（先取出物品即可拆）',
  furnace_input_not_empty: '熔炉原料槽里还有原料未取出，暂不直接拆毁（先取出物品即可拆）',
  furnace_fuel_not_empty: '熔炉燃料槽里还有燃料未取出，暂不直接拆毁（先取出物品即可拆）',
  furnace_burning: '熔炉正在燃烧烧炼，等熄火或清空后再拆（以免烧炼中途掉落损失）',
  furnace_not_empty: '熔炉里还有物品未清空，先取出后再拆',
  pickaxe_required_for_furnace: '手头没有可用镐子，徒手挖熔炉会碎掉不掉落，请先带上石镐或木镐',
  line_of_sight_blocked: '目标方块被前方遮挡挡住了视线，需要换个站位或先清掉挡路方块',
  block_too_far: '目标距离太远，手够不到',
  target_out_of_reach: '目标距离太远，手够不到',
  not_water_source: '目标格是流动水不是静态水源，木桶只能盛起静止水源',
  bucket_fill_failed: '用木桶盛水没能成功装满，需贴近静态水源重试',
  bucket_line_of_sight_blocked: '倒水或舀水视线被墙体或窗户挡住了，需先走到无遮挡的一侧再操作',
  bucket_pour_failed: '倒出的液体没落进目标格，需走近无遮挡位置确认后再试',
  target_block_is_air: '目标位置已经是空气了',
  block_not_loaded: '目标位置的区块尚未加载完整',
  block_unloaded: '目标位置的区块尚未加载完整',
  world_unloaded: '目标位置的区块尚未加载完整',
  unbreakable: '这个方块性质坚硬或属于基岩类不可破坏方块，没法挖掉',
  use_item_timeout: '对目标使用物品等待服务端响应超时',
  hand_action_timeout: '手部交互等待服务端响应超时',
  container_timeout: '打开或存取容器等待响应超时',
  container_failed: '打开或存取容器时没能顺利完成',
  not_a_container: '目标方块不是可用的容器',
  open_container_unavailable: '当前环境暂不支持打开容器界面',
  window_aborted: '容器操作被新的指令打断',
  window_previous_in_flight: '上一个容器窗口还没完全关稳，稍等再试即可',
  not_a_scaffold_block: '这个方块不是可自动回收的临时垫脚方块',
  player_building_protected: '目标属于玩家建筑结构，已避开以免误拆',
  blueprint_required: '建造建筑或构筑物必须先用 mc_blueprint 规划蓝图再用 build_blueprint 施工，不能用 place_blocks 手拼',
  not_natural_ground: '目标原木未长在自然地面上（疑似人工构筑），已跳过以免误拆',
  not_a_sign: '目标方块不是告示牌',
  sign_too_many_lines: '告示牌文字超过了 4 行上限',
  sign_line_too_long: '告示牌单行文字超过了 45 个字符上限',
  sign_not_writable: '该告示牌当前不可写入（可能已被涂蜡锁定）',
  invalid_sign_text: '告示牌文字格式无效',
  update_sign_unavailable: '当前环境暂不支持给告示牌写字',
  update_sign_failed: '往告示牌写入文字时没能成功',
  update_sign_timeout: '写入告示牌文字等待响应超时',
  block_not_found: '目标位置没有找到对应方块',
  block_not_activatable: '目标方块不支持直接开关交互',
  activate_block_unavailable: '当前环境暂不支持开关方块交互',
  sleep_primitive_unavailable: '当前环境暂不支持入睡操作',
  not_a_bed: '指定坐标上的方块不是床',
  invalid_pattern: '提供的操作模式不受支持',
  invalid_direction: '提供的方向参数无效',
  missing_direction: '按该模式操作需要明确提供方向',
};

/** 将字符串中的小写下划线 MC 标识符（含单节 `minecraft:<id>`）与内部原因码替换为自然中文表达。 */
export function sanitizeMcHumanText(raw: string): string {
  return sanitizeMcSingleLineText(raw).replace(
    /\bminecraft:([a-z][a-z0-9_]*)\b|\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g,
    (_full, nsId?: string, multiId?: string) => {
      const id = (nsId ?? multiId ?? '').trim();
      if (id === '') return '';
      const outcomeHit = ownRecordValue(OUTCOME_REASON_CN, id);
      if (outcomeHit !== undefined) {
        return outcomeHit;
      }
      const behHit = ownRecordValue(BEHAVIOR_LABEL_CN, id);
      if (behHit !== undefined) {
        return behHit;
      }
      return formatMcReadableName(id, 'auto');
    },
  );
}

/** 将内部脚本状态码 / 失败原因转为自然人类描述，绝不透传 `pickup_blocked`、`mode_stuck`、`out_of_autonomy_radius` 等原串。 */
export function formatMcOutcomeReason(
  reason: string | null | undefined,
  detail?: string | null,
): string | null {
  let cleanReason = typeof reason === 'string' ? sanitizeMcSingleLineText(reason) : '';
  const cleanDetail = typeof detail === 'string' ? sanitizeMcSingleLineText(detail) : '';

  // 剥离 Worker 沙箱抛出的 `Error: Behavior aborted: <code> at ... (file:///...)` 原始堆栈与路径
  const abortMatch = /^(?:error:\s*)?behavior\s+aborted:\s*([a-z0-9_:-]+)(?:\s+at\s+.*)?$/i.exec(
    cleanReason,
  );
  if (abortMatch?.[1]) {
    cleanReason = abortMatch[1].trim();
  } else if (/\bat\s+.*(?:file:\/\/\/|\.js:\d+:\d+)/i.test(cleanReason)) {
    cleanReason = cleanReason.split(/\s+at\s+/i)[0]?.replace(/^error:\s*/i, '').trim() ?? '';
  }

  if (
    cleanDetail !== '' &&
    (cleanDetail.includes('ignoreDanger') ||
      cleanReason === 'item_not_in_chest' ||
      cleanReason === 'unknown_item' ||
      ((cleanReason === 'out_of_reach' ||
        cleanReason === 'no_scaffold_blocks' ||
        cleanReason === 'ceiling_blocked') &&
        /[\u4e00-\u9fff]/.test(cleanDetail)))
  ) {
    return sanitizeMcHumanText(cleanDetail);
  }

  if (cleanReason !== '') {
    const exactHit = ownRecordValue(OUTCOME_REASON_CN, cleanReason);
    if (exactHit !== undefined) {
      return exactHit;
    }
    const lower = cleanReason.toLowerCase();
    const lowerHit = ownRecordValue(OUTCOME_REASON_CN, lower);
    if (lowerHit !== undefined) {
      return lowerHit;
    }
    if (lower.startsWith('drop_')) {
      return '把物品丢出时没能成功';
    }
    if (lower.startsWith('halt:')) {
      return '收到急停指令已停下';
    }
    if (lower.startsWith('reflex:')) {
      return '因突发危险触发了保命躲避';
    }
    if (lower.startsWith('update_sign_failed:')) {
      return OUTCOME_REASON_CN['update_sign_failed']!;
    }
    if (/^[a-z][a-z0-9_:-]*$/.test(cleanReason)) {
      if (cleanDetail !== '') {
        return sanitizeMcHumanText(cleanDetail);
      }
      return '动作遇阻未能完成';
    }
    return sanitizeMcHumanText(cleanReason);
  }

  if (cleanDetail !== '') {
    return sanitizeMcHumanText(cleanDetail);
  }
  return null;
}

function toHalfUnitString(points: number): string {
  const halfSteps = Math.max(0, Math.round(points));
  const units = halfSteps / 2;
  return Number.isInteger(units) ? String(units) : units.toFixed(1);
}

/** 将 MC 生命值（0..20）转为玩家口语心数与状态描述（绝不输出 `X/20`）。 */
export function formatMcHealthSummary(health: number): string {
  const hearts = toHalfUnitString(health);
  if (health >= 19.5) return '血量健康（满格）';
  if (health >= 18) return '血量健康（接近满格）';
  if (health >= 14) return `血量较安全（约 ${hearts} 格血）`;
  if (health >= 8) return `有些受伤（约 ${hearts} 格血）`;
  if (health >= 5) return `血量偏低（仅剩约 ${hearts} 格血）`;
  return `快没血了（只剩约 ${hearts} 格血）`;
}

/** 将 MC 饱食度（0..20）转为玩家口语鸡腿格数与状态描述（绝不输出 `X/20`）。 */
export function formatMcFoodSummary(food: number): string {
  const drumsticks = toHalfUnitString(food);
  if (food >= 18) return '不饿（饱食充足）';
  if (food >= 13) return `不太饿（约 ${drumsticks} 格）`;
  if (food >= 9) return `微饿（约 ${drumsticks} 格）`;
  if (food >= 7) return `有点饿（约 ${drumsticks} 格）`;
  if (food >= 3) return `很饿跑不动了（约 ${drumsticks} 格）`;
  return `快饿扁了（仅剩约 ${drumsticks} 格）`;
}

function isLowToolDurability(remaining: number | null, maxDurability: number | null): boolean {
  if (remaining === null || maxDurability === null || maxDurability <= 0) return false;
  return remaining <= 15 || remaining / maxDurability <= 0.15;
}

function formatObservedCategoryLabel(cat: string): string {
  switch (cat) {
    case 'player':
      return '玩家';
    case 'hostileMob':
      return '敌对生物';
    case 'passive':
      return '动物';
    case 'object':
      return '物体';
    case 'item':
      return '掉落物';
    default:
      return '未知';
  }
}

function formatObservedDistance(rawDist: unknown, cat: string): string {
  if (typeof rawDist !== 'number' || !Number.isFinite(rawDist)) return '';
  const dist = Math.max(0, rawDist);
  if (dist <= 12 || cat === 'hostileMob' || cat === 'player') {
    return ` ${Math.round(dist)} 格`;
  }
  const bucket = Math.max(12, Math.round(dist / 4) * 4);
  return ` 约 ${bucket} 格`;
}

/** 将附近观察实体列表压成自然中文摘要（最多展示 8 个）。 */
export function describeObservation(observed: readonly unknown[]): string {
  const parts: string[] = [];

  for (const raw of observed.slice(0, 8)) {
    const o = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const name = String(o['displayName'] ?? o['handle'] ?? '未知');
    const cat = String(o['category'] ?? 'unknown');
    const d = formatObservedDistance(o['distance'], cat);
    if (cat === 'item') {
      const rawItemName =
        typeof o['itemName'] === 'string' && o['itemName'].trim() !== ''
          ? o['itemName'].trim()
          : name;
      const itemLabel =
        rawItemName === '' || rawItemName.toLowerCase() === 'item'
          ? '未知物品'
          : formatMcReadableName(rawItemName, 'item');
      const itemCount =
        typeof o['itemCount'] === 'number' && Number.isFinite(o['itemCount']) && o['itemCount'] > 1
          ? Math.floor(o['itemCount'])
          : 1;
      const countText = itemCount > 1 ? `×${itemCount}` : '';
      parts.push(`${itemLabel}${countText}（掉落物${d}）`);
      continue;
    }
    const entityLabel =
      cat === 'player'
        ? sanitizeMcSingleLineText(name) || '玩家'
        : formatMcReadableName(name, 'entity');
    const catLabel = formatObservedCategoryLabel(cat);
    parts.push(`${entityLabel}（${catLabel}${d}）`);
  }

  return parts.length === 0 ? '附近没有可见实体' : `附近：${parts.join('、')}`;
}

function formatToolSlotEntry(t: InventoryToolEntry): string {
  const label = formatMcReadableName(t.name, 'item');
  if (isLowToolDurability(t.remainingDurability, t.maxDurability)) {
    return `${label}(低耐久·余${t.remainingDurability})`;
  }
  return label;
}

const CONTAINER_LABEL_CN: Readonly<Record<string, string>> = {
  chest: '箱子',
  trapped_chest: '陷阱箱',
  barrel: '木桶',
  furnace: '熔炉',
  blast_furnace: '高炉',
  smoker: '烟熏炉',
};

const WOOD_SPECIES_CN: Readonly<Record<string, string>> = {
  oak: '橡木',
  spruce: '云杉',
  birch: '白桦',
  jungle: '丛林',
  acacia: '金合欢',
  dark_oak: '深色橡木',
  mangrove: '红树林',
  cherry: '樱花',
  pale_oak: '苍白橡木',
  bamboo: '竹',
  crimson: '绯红',
  warped: '诡异',
};

const ARMOR_MATERIAL_CN: Readonly<Record<string, string>> = {
  leather: '皮革',
  chainmail: '锁链',
  iron: '铁',
  golden: '金',
  diamond: '钻石',
  netherite: '下界合金',
};

const ARMOR_PART_CN: Readonly<Record<string, string>> = {
  helmet: '头盔',
  chestplate: '胸甲',
  leggings: '护腿',
  boots: '靴子',
};

const ITEM_LABEL_CN: Readonly<Record<string, string>> = {
  cobblestone: '圆石',
  stone: '石头',
  smooth_stone: '平滑石头',
  cobbled_deepslate: '深板岩圆石',
  deepslate: '深板岩',
  dirt: '泥土',
  grass_block: '草方块',
  sand: '沙子',
  red_sand: '红沙',
  gravel: '沙砾',
  glass: '玻璃',
  obsidian: '黑曜石',
  netherrack: '下界岩',
  nether_brick: '下界砖',
  clay_ball: '黏土球',
  clay: '黏土块',
  brick: '红砖',
  terracotta: '陶瓦',
  coal: '煤炭',
  charcoal: '木炭',
  coal_block: '煤炭块',
  coal_ore: '煤矿石',
  deepslate_coal_ore: '深层煤矿石',
  raw_iron: '粗铁',
  iron_ore: '铁矿石',
  deepslate_iron_ore: '深层铁矿石',
  iron_ingot: '铁锭',
  iron_block: '铁块',
  raw_copper: '粗铜',
  copper_ore: '铜矿石',
  deepslate_copper_ore: '深层铜矿石',
  copper_ingot: '铜锭',
  raw_gold: '粗金',
  gold_ore: '金矿石',
  deepslate_gold_ore: '深层金矿石',
  gold_ingot: '金锭',
  diamond: '钻石',
  diamond_ore: '钻石矿石',
  deepslate_diamond_ore: '深层钻石矿石',
  emerald: '绿宝石',
  lapis_lazuli: '青金石',
  redstone: '红石',
  ancient_debris: '远古残骸',
  netherite_scrap: '下界合金碎片',
  netherite_ingot: '下界合金锭',
  stick: '木棍',
  torch: '火把',
  soul_torch: '灵魂火把',
  crafting_table: '工作台',
  furnace: '熔炉',
  blast_furnace: '高炉',
  smoker: '烟熏炉',
  chest: '箱子',
  trapped_chest: '陷阱箱',
  barrel: '木桶',
  blaze_rod: '烈焰棒',
  bamboo: '竹子',
  kelp: '海带',
  dried_kelp: '干海带',
  dried_kelp_block: '干海带块',
  shield: '盾牌',
  elytra: '鞘翅',
  totem_of_undying: '不死图腾',
  trident: '三叉戟',
  mace: '重锤',
  wind_charge: '风弹',
  brush: '刷子',
  bow: '弓',
  crossbow: '弩',
  arrow: '箭',
  flint: '燧石',
  flint_and_steel: '打火石',
  bucket: '铁桶',
  water_bucket: '水桶',
  lava_bucket: '熔岩桶',
  wheat: '小麦',
  wheat_seeds: '小麦种子',
  bread: '面包',
  apple: '苹果',
  golden_apple: '金苹果',
  enchanted_golden_apple: '附魔金苹果',
  carrot: '胡萝卜',
  golden_carrot: '金胡萝卜',
  potato: '马铃薯',
  baked_potato: '烤马铃薯',
  sweet_berries: '甜浆果',
  beef: '生牛肉',
  cooked_beef: '熟牛排',
  porkchop: '生猪排',
  cooked_porkchop: '熟猪排',
  chicken: '生鸡肉',
  cooked_chicken: '熟鸡肉',
  mutton: '生羊肉',
  cooked_mutton: '熟羊肉',
  rabbit: '生兔肉',
  cooked_rabbit: '熟兔肉',
  cod: '生鳕鱼',
  cooked_cod: '熟鳕鱼',
  salmon: '生三文鱼',
  cooked_salmon: '熟三文鱼',
  rotten_flesh: '腐肉',
  bone: '骨头',
  string: '线',
  feather: '羽毛',
  leather: '皮革',
  gunpowder: '火药',
  ender_pearl: '末影珍珠',
  melon_slice: '西瓜片',
};

function normalizeMcIdForDisplay(rawName: string | null | undefined): string {
  if (typeof rawName !== 'string') return '';
  const trimmed = rawName.trim().toLowerCase();
  return trimmed.startsWith('minecraft:') ? trimmed.slice('minecraft:'.length) : trimmed;
}

/** 将方块/容器 ID 转译为自然中文容器类型名称。 */
export function formatMcContainerTypeName(rawName: string | null | undefined): string {
  const n = normalizeMcIdForDisplay(rawName);
  if (n === '') return '容器';
  return ownRecordValue(CONTAINER_LABEL_CN, n) ?? n;
}

/** 将 Minecraft 物品 ID 转译为面向玩家/叙事的易读中文名。 */
export function formatMcReadableItemName(rawName: string | null | undefined): string {
  const n = normalizeMcIdForDisplay(rawName);
  if (n === '') return '物品';
  const toolHit = ownRecordValue(TOOL_LABEL_CN, n);
  if (toolHit !== undefined) return toolHit;
  const itemHit = ownRecordValue(ITEM_LABEL_CN, n);
  if (itemHit !== undefined) return itemHit;
  const commonHit = ownRecordValue(MC_COMMON_LABEL_CN, n);
  if (commonHit !== undefined) return commonHit;

  for (const [species, label] of Object.entries(WOOD_SPECIES_CN)) {
    if (n === `${species}_planks`) return `${label}木板`;
    if (n === `${species}_log`) return `${label}原木`;
    if (n === `stripped_${species}_log`) return `去皮${label}原木`;
    if (n === `${species}_wood`) return `${label}木`;
    if (n === `${species}_door`) return `${label}木门`;
    if (n === `${species}_sapling`) return `${label}树苗`;
  }
  for (const [mat, matLabel] of Object.entries(ARMOR_MATERIAL_CN)) {
    for (const [part, partLabel] of Object.entries(ARMOR_PART_CN)) {
      if (n === `${mat}_${part}`) return `${matLabel}${partLabel}`;
    }
  }
  const compoundHit = formatMcCompoundSuffixName(n);
  if (compoundHit !== null) return compoundHit;
  return n;
}

/** 将 `{ itemName, count }` 列表格式化为 `铁锭×4、圆石×16`。 */
export function formatMcItemCountList(
  entries: readonly { readonly itemName: string; readonly count: number }[],
): string {
  if (entries.length === 0) return '';
  return entries
    .filter((e) => e && e.count > 0)
    .map((e) => `${formatMcReadableItemName(e.itemName)}×${e.count}`)
    .join('、');
}

function parseMcSlotItem(raw: unknown): { readonly itemName: string; readonly count: number } | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec['itemName'] === 'string' ? rec['itemName'].trim() : '';
  const cnt = typeof rec['count'] === 'number' && Number.isFinite(rec['count']) ? Math.floor(rec['count']) : 0;
  return name !== '' && cnt > 0 ? { itemName: name, count: cnt } : null;
}

function formatMcFurnaceSnapshotSummary(rawFurnace: unknown): string | null {
  if (rawFurnace === null || typeof rawFurnace !== 'object' || Array.isArray(rawFurnace)) return null;
  const rec = rawFurnace as Record<string, unknown>;
  const input = parseMcSlotItem(rec['input']);
  const fuel = parseMcSlotItem(rec['fuel']);
  const output = parseMcSlotItem(rec['output']);
  const burning = rec['burning'] === true;
  if (input === null && fuel === null && output === null) {
    return burning ? '槽位均空（余火尚在）' : '炉内目前是空的';
  }
  const inputPart = input !== null ? `${formatMcReadableItemName(input.itemName)}×${input.count}` : '空';
  const fuelPart = fuel !== null ? `${formatMcReadableItemName(fuel.itemName)}×${fuel.count}` : '空';
  const burnLabel = burning ? '（燃烧中）' : '（已熄火）';
  const outputPart = output !== null ? `${formatMcReadableItemName(output.itemName)}×${output.count}` : '空';
  return `原料：${inputPart}，燃料：${fuelPart}${burnLabel}，成品：${outputPart}`;
}

function formatMcItemArraySummary(
  rawItems: unknown,
  maxShown: number,
): { readonly summary: string; readonly totalKinds: number } {
  const arr = Array.isArray(rawItems) ? rawItems : [];
  const valid: { readonly itemName: string; readonly count: number }[] = [];
  for (const item of arr) {
    const parsed = parseMcSlotItem(item);
    if (parsed !== null) valid.push(parsed);
  }
  if (valid.length === 0) {
    return { summary: '空的', totalKinds: 0 };
  }
  const headText = formatMcItemCountList(valid.slice(0, maxShown));
  return {
    summary: valid.length > maxShown ? `${headText} 等共 ${valid.length} 种` : headText,
    totalKinds: valid.length,
  };
}

/** 将坐标 `{ x, y, z }` 格式化为整数坐标 `(x, y, z)`。 */
export function formatMcBlockCoords(pos: unknown): string {
  if (pos === null || typeof pos !== 'object' || Array.isArray(pos)) return '';
  const r = pos as Record<string, unknown>;
  const x = typeof r['x'] === 'number' && Number.isFinite(r['x']) ? Math.floor(r['x']) : null;
  const y = typeof r['y'] === 'number' && Number.isFinite(r['y']) ? Math.floor(r['y']) : null;
  const z = typeof r['z'] === 'number' && Number.isFinite(r['z']) ? Math.floor(r['z']) : null;
  if (x === null || y === null || z === null) return '';
  return `(${x}, ${y}, ${z})`;
}

const ENCHANTMENT_LABEL_CN: Readonly<Record<string, string>> = {
  silk_touch: '精准采集',
  fortune: '时运',
  efficiency: '效率',
  unbreaking: '耐久',
  mending: '经验修补',
  sharpness: '锋利',
  smite: '亡灵杀手',
  bane_of_arthropods: '节肢杀手',
  knockback: '击退',
  fire_aspect: '火焰附加',
  looting: '抢夺',
  sweeping_edge: '横扫之刃',
  protection: '保护',
  fire_protection: '火焰保护',
  blast_protection: '爆炸保护',
  projectile_protection: '弹射物保护',
  feather_falling: '摔落保护',
  respiration: '水下呼吸',
  aqua_affinity: '水下速掘',
  depth_strider: '深海探索者',
  frost_walker: '冰霜行者',
  thorns: '荆棘',
  soul_speed: '灵魂疾行',
  swift_sneak: '迅捷潜行',
  power: '力量',
  punch: '冲击',
  flame: '火矢',
  infinity: '无限',
  quick_charge: '快速装填',
  multishot: '多重射击',
  piercing: '穿透',
  loyalty: '忠诚',
  impaling: '穿刺',
  riptide: '激流',
  channeling: '引雷',
  density: '致密',
  breach: '破甲',
  wind_burst: '风爆',
  luck_of_the_sea: '海之眷顾',
  lure: '饵钓',
  vanishing_curse: '消失诅咒',
  binding_curse: '绑定诅咒',
};

const ROMAN_NUMERALS = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'] as const;

/** 将附魔 ID 与等级转译为简明中文（如 `效率III`、`精准采集`）。 */
export function formatEnchantmentCn(rawName: string, level = 1): string {
  const n = normalizeMcIdForDisplay(rawName);
  const label = ownRecordValue(ENCHANTMENT_LABEL_CN, n) ?? n;
  const lvl = Number.isFinite(level) ? Math.max(1, Math.floor(level)) : 1;
  if (lvl === 1 && (n === 'silk_touch' || n === 'mending' || n === 'aqua_affinity' || n === 'infinity' || n === 'flame' || n === 'multishot' || n === 'channeling')) {
    return label;
  }
  const roman = lvl >= 1 && lvl < ROMAN_NUMERALS.length ? ROMAN_NUMERALS[lvl]! : String(lvl);
  return `${label}${roman}`;
}

function clampSlotWithRequiredTail(
  body: string,
  tail: string,
  maxBytes: number,
  maxCodepoints: number,
): string {
  const full = body !== '' ? `${body}｜${tail}` : tail;
  if ([...full].length <= maxCodepoints && Buffer.byteLength(full, 'utf8') <= maxBytes) {
    return full;
  }
  const sepTail = `｜${tail}`;
  const tailBytes = Buffer.byteLength(sepTail, 'utf8');
  const tailChars = [...sepTail].length;
  const budgetBytes = Math.max(0, maxBytes - tailBytes);
  const budgetChars = Math.max(0, maxCodepoints - tailChars);
  if (budgetBytes <= 0 || budgetChars <= 0 || body === '') {
    return clampSlotText(tail, maxBytes, maxCodepoints);
  }
  const clampedBody = clampSlotText(body, budgetBytes, budgetChars);
  return clampedBody !== '' ? `${clampedBody}${sepTail}` : clampSlotText(tail, maxBytes, maxCodepoints);
}

const SLOT_KEY_MAT_NAMES = new Set(['stick', 'cobblestone', 'cobbled_deepslate', 'blackstone', 'iron_ingot', 'diamond', 'coal', 'charcoal']);

function isKeyMaterialCoveredItem(name: string): boolean {
  return (
    SLOT_KEY_MAT_NAMES.has(name) ||
    name.endsWith('_log') ||
    name.endsWith('_stem') ||
    name.endsWith('_planks') ||
    name === 'bamboo_block' ||
    name === 'stripped_bamboo_block'
  );
}

/** 构造 `self.inventory` 状态槽紧凑中文文本（严格裁剪在 200 码点与 280 UTF-8 字节内，并保尾部空槽计数）。 */
export function formatMcInventorySlotText(summary: InventorySummary): string {
  const parts: string[] = [];
  const toolNameSet = new Set(summary.tools.map((t) => t.name.toLowerCase()));

  if (summary.tools.length > 0) {
    const dedup = new Map<string, InventoryToolEntry>();
    for (const t of summary.tools) {
      const existing = dedup.get(t.name);
      if (
        existing === undefined ||
        (t.remainingDurability ?? 0) > (existing.remainingDurability ?? 0)
      ) {
        dedup.set(t.name, t);
      }
    }
    const toolList = [...dedup.values()].slice(0, 4).map(formatToolSlotEntry);
    parts.push(`工具：${toolList.join('、')}`);
  } else {
    parts.push('工具：无');
  }

  const km = summary.keyMaterials;
  const matParts: string[] = [];
  if (km.logs > 0) matParts.push(`原木${km.logs}`);
  if (km.planks > 0) matParts.push(`木板${km.planks}`);
  if (km.sticks > 0) matParts.push(`木棍${km.sticks}`);
  if (km.cobblestone > 0) matParts.push(`圆石${km.cobblestone}`);
  if (km.ironIngots > 0) matParts.push(`铁锭${km.ironIngots}`);
  if (km.coal > 0) matParts.push(`煤炭${km.coal}`);
  if (km.diamonds > 0) matParts.push(`钻石${km.diamonds}`);
  if (matParts.length > 0) {
    parts.push(`材料：${matParts.join('、')}`);
  }

  const otherItems = summary.items.filter((it) => {
    const low = it.name.toLowerCase();
    if (ownRecordValue(TOOL_LABEL_CN, low) || toolNameSet.has(low)) return false;
    if (matParts.length > 0 && isKeyMaterialCoveredItem(low)) return false;
    return true;
  });
  if (otherItems.length > 0) {
    const topOther = otherItems
      .slice(0, 3)
      .map((it) => `${formatMcReadableName(it.name, 'item')}×${it.count}`);
    parts.push(`物品：${topOther.join('、')}`);
  }

  let rawMeatCount = 0;
  for (const it of summary.items) {
    if (RAW_MEAT_ITEM_SET.has(it.name.toLowerCase())) {
      rawMeatCount += it.count;
    }
  }
  const foodPart =
    rawMeatCount > 0
      ? `安全食物${km.safeFoodCount}(生肉${rawMeatCount})`
      : `安全食物${km.safeFoodCount}`;
  parts.push(foodPart);

  const tail =
    summary.emptySlots <= 0
      ? `背包已满(0/${summary.totalSlots})`
      : `空槽${summary.emptySlots}/${summary.totalSlots}`;
  return clampSlotWithRequiredTail(parts.join('｜'), tail, MAX_SLOT_TEXT_BYTES, 200);
}

/** 构造供 `mc-world-view` 使用的无损完整背包文本（列出全部工具实例状态、附魔、副手与全部物品）。 */
export function formatMcInventoryFullText(summary: InventorySummary): string {
  const parts: string[] = [];
  const toolNameSet = new Set(summary.tools.map((t) => t.name.toLowerCase()));

  if (summary.tools.length > 0) {
    const grouped = new Map<string, { count: number; entries: InventoryToolEntry[] }>();
    for (const t of summary.tools) {
      const key = t.name.toLowerCase();
      let g = grouped.get(key);
      if (g === undefined) {
        g = { count: 0, entries: [] };
        grouped.set(key, g);
      }
      g.count += 1;
      g.entries.push(t);
    }
    const toolEntries: string[] = [];
    for (const { entries } of grouped.values()) {
      entries.sort((a, b) => (b.remainingDurability ?? -1) - (a.remainingDurability ?? -1));
      const allSameHealthyPlain =
        entries.length > 1 &&
        entries.every(
          (e) =>
            !isLowToolDurability(e.remainingDurability, e.maxDurability) &&
            (e.enchantments?.length ?? 0) === 0 &&
            !e.enchanted,
        ) &&
        entries.every((e) => e.remainingDurability === entries[0]!.remainingDurability);

      if (allSameHealthyPlain) {
        const best = entries[0]!;
        const label = formatMcReadableName(best.name, 'item');
        const rem = best.remainingDurability;
        const durTag = typeof rem === 'number' && Number.isFinite(rem) ? `(余${rem})` : '';
        toolEntries.push(`${label}×${entries.length}${durTag}`);
      } else {
        for (const t of entries) {
          const label = formatMcReadableName(t.name, 'item');
          const rem = t.remainingDurability;
          const tags: string[] = [];
          if (isLowToolDurability(rem, t.maxDurability)) {
            tags.push(`快坏余${rem}`);
          } else if (typeof rem === 'number' && Number.isFinite(rem)) {
            tags.push(`余${rem}`);
          }
          if (Array.isArray(t.enchantments) && t.enchantments.length > 0) {
            tags.push(t.enchantments.slice(0, 3).map((e) => formatEnchantmentCn(e.name, e.level)).join('/'));
          } else if (t.enchanted) {
            tags.push('已附魔');
          }
          toolEntries.push(tags.length > 0 ? `${label}(${tags.join(',')})` : label);
        }
      }
    }
    parts.push(`工具：${toolEntries.join('、')}`);
  } else {
    parts.push('工具：无');
  }

  if (summary.offHandItemName) {
    const ohLabel = formatMcReadableName(summary.offHandItemName, 'item');
    const ohCnt = summary.offHandItem?.count ?? 1;
    parts.push(`副手：${ohLabel}${ohCnt > 1 ? `×${ohCnt}` : ''}`);
  }

  const nonToolItems = summary.items.filter(
    (it) => it && it.count > 0 && !toolNameSet.has(it.name.toLowerCase()),
  );
  if (nonToolItems.length > 0) {
    const itemList = nonToolItems.map(
      (it) => `${formatMcReadableName(it.name, 'item')}×${it.count}`,
    );
    parts.push(`物品：${itemList.join('、')}`);
  } else {
    parts.push('物品：无');
  }

  const km = summary.keyMaterials;
  let rawMeatCount = 0;
  let solidBuildBlocks = 0;
  for (const it of summary.items) {
    if (!it || it.count <= 0) continue;
    const low = it.name.toLowerCase();
    if (RAW_MEAT_ITEM_SET.has(low)) {
      rawMeatCount += it.count;
    }
    if (SOLID_BUILD_BLOCK_SET.has(low) || low.endsWith('_planks')) {
      solidBuildBlocks += it.count;
    }
  }
  const foodPart =
    rawMeatCount > 0
      ? `安全食物${km.safeFoodCount}(生肉${rawMeatCount})`
      : `安全食物${km.safeFoodCount}`;
  parts.push(foodPart);
  if (solidBuildBlocks > 0 || km.logs > 0) {
    parts.push(
      km.logs > 0
        ? `可建方块约${solidBuildBlocks}(原木可合+${km.logs * 4}木板)`
        : `可建方块约${solidBuildBlocks}`,
    );
  }
  parts.push(
    summary.emptySlots <= 0
      ? `背包已满(0/${summary.totalSlots})`
      : `空槽${summary.emptySlots}/${summary.totalSlots}`,
  );

  return clampSlotText(parts.join('｜'), 2400, 900);
}

const SOLID_BUILD_BLOCK_SET = new Set([
  'cobblestone',
  'cobbled_deepslate',
  'stone',
  'deepslate',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'dirt',
  'coarse_dirt',
  'sandstone',
  'red_sandstone',
  'stone_bricks',
  'bricks',
  'mud_bricks',
  'smooth_stone',
  'blackstone',
  'netherrack',
  'bamboo_block',
]);

/** 根据 MC 时刻（0..23999）返回自然太阳位置与天色质感描述（零分钟/秒倒计时，确定性稳定）。 */
export function describeMcSkyCue(timeOfDay: number | null | undefined): string | null {
  if (typeof timeOfDay !== 'number' || !Number.isFinite(timeOfDay)) return null;
  const normalized = ((Math.floor(timeOfDay) % 24_000) + 24_000) % 24_000;
  if (normalized < 1_500) return '太阳刚升起，天亮了';
  if (normalized < 5_000) return '阳光明亮';
  if (normalized < 7_500) return '太阳当头，光线充足';
  if (normalized < 10_500) return '天色还很亮';
  if (normalized < 12_000) return '太阳偏西，天还亮着';
  if (normalized < 12_600) return '太阳正在落山，天色转暗';
  if (normalized < 13_000) return '暮色渐深，马上天黑';
  if (normalized < 17_000) return '天已黑，月出星现';
  if (normalized < 21_500) return '夜色正浓';
  if (normalized < 22_500) return '夜色渐退';
  return '东方泛白，天快亮了';
}

/** 兼容导出：返回自然太阳位置与天色提示（已移除精确分秒倒计时，避免制造早躲焦虑）。 */
export function describeMcTimeOfDayCountdown(timeOfDay: number | null | undefined): string | null {
  return describeMcSkyCue(timeOfDay);
}

/** 将 MC 时刻（0..23999）转成自然时段标签。 */
export function describeMcTimeOfDay(timeOfDay: number | null | undefined): string | null {
  if (typeof timeOfDay !== 'number' || !Number.isFinite(timeOfDay)) return null;
  const normalized = ((Math.floor(timeOfDay) % 24_000) + 24_000) % 24_000;
  if (normalized < 1_500) return '清晨';
  if (normalized < 5_000) return '上午';
  if (normalized < 7_500) return '正午';
  if (normalized < 10_500) return '午后';
  if (normalized < 12_000) return '傍晚';
  if (normalized < 13_000) return '黄昏';
  if (normalized < 22_500) return '夜晚';
  return '黎明';
}

const DAMAGE_TYPE_LABEL_CN: Readonly<Record<string, string>> = {
  fall: '摔落伤害',
  in_fire: '明火灼伤',
  on_fire: '火焰灼烧',
  campfire: '营火烫伤',
  lava: '岩浆烫伤',
  hot_floor: '岩浆块烫伤',
  magma: '岩浆块烫伤',
  drown: '溺水窒息',
  starve: '饥饿掉血',
  sweet_berry_bush: '浆果丛刺伤',
  cactus: '仙人掌刺伤',
  arrow: '箭矢射击',
  trident: '三叉戟投掷',
  fireball: '火球冲击',
  wither_skull: '凋灵之首轰击',
  thrown: '投掷物砸击',
  magic: '魔法伤害',
  indirect_magic: '药水魔法伤害',
  lightning_bolt: '雷击',
  cramming: '实体挤压',
  in_wall: '方块窒息',
  suffocation: '方块窒息',
  freeze: '细雪冻伤',
  wither: '凋零侵蚀',
  explosion: '爆炸冲击',
  player_explosion: '爆炸冲击',
  sonic_boom: '监守者音波冲击',
  thorns: '荆棘反伤',
  sting: '蜂刺蜇伤',
  mob_attack: '敌对生物攻击',
  mob_attack_no_aggro: '生物攻击',
  mob_projectile: '远程生物投射物',
  player_attack: '玩家攻击',
  outside_border: '世界边界伤害',
  fly_into_wall: '撞墙动能伤害',
  stalagmite: '石笋刺伤',
  falling_stalactite: '坠落钟乳石砸伤',
  falling_anvil: '坠落铁砧砸伤',
  falling_block: '坠落方块砸伤',
};

/** 将 `damage_event` 伤害类型/实名归因转为简洁自然中文原因（供汇报与测试断言）。 */
export function formatDamageCauseCn(
  damageType?: string | null,
  sourceName?: string | null,
  directSourceName?: string | null,
): string {
  const normType =
    typeof damageType === 'string' && damageType.trim() !== ''
      ? damageType.trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_')
      : '';
  const typeCn =
    normType !== '' && Object.hasOwn(DAMAGE_TYPE_LABEL_CN, normType)
      ? DAMAGE_TYPE_LABEL_CN[normType] ?? null
      : null;
  const attackerCn =
    typeof sourceName === 'string' && sourceName.trim() !== ''
      ? formatMcReadableName(sourceName.trim(), 'entity')
      : null;
  const directCn =
    typeof directSourceName === 'string' && directSourceName.trim() !== ''
      ? formatMcReadableName(directSourceName.trim(), 'entity')
      : null;

  if (attackerCn !== null && typeCn !== null && normType !== 'mob_attack' && normType !== 'player_attack') {
    return `${attackerCn}的${typeCn}`;
  }
  if (attackerCn !== null && directCn !== null && directCn !== attackerCn) {
    return `${attackerCn}射出的${directCn}`;
  }
  if (attackerCn !== null) {
    return `${attackerCn}攻击`;
  }
  if (directCn !== null && typeCn !== null) {
    return `${directCn}${typeCn}`;
  }
  if (typeCn !== null) {
    return typeCn;
  }
  if (directCn !== null) {
    return `${directCn}攻击`;
  }
  return '不明来源伤害';
}

function isDuskOrNight(timeOfDay: number | null | undefined): boolean | null {
  if (typeof timeOfDay !== 'number' || !Number.isFinite(timeOfDay)) return null;
  const normalized = ((Math.floor(timeOfDay) % 24_000) + 24_000) % 24_000;
  return normalized >= 12_500 && normalized < 23_000;
}

export function formatHeldItemBrief(item: McEnvironmentExtras['heldItem']): string | null {
  if (item === null || item.name.trim() === '') return null;
  const label = formatMcReadableName(item.name, 'item');
  if (item.maxDurability !== null && item.maxDurability > 0 && item.durabilityUsed !== null) {
    const remaining = Math.max(0, item.maxDurability - item.durabilityUsed);
    if (isLowToolDurability(remaining, item.maxDurability)) {
      return `${label}（快用坏了，约余 ${remaining} 次）`;
    }
    return label;
  }
  return item.count > 1 ? `${label}×${item.count}` : label;
}

const RAW_MEAT_ITEM_SET = new Set([
  'beef',
  'porkchop',
  'chicken',
  'mutton',
  'rabbit',
  'cod',
  'salmon',
]);

function formatCombatReadinessBriefCn(readiness: CombatReadinessResult): string {
  if (readiness.action === 'engage') {
    return readiness.hostilesWithin12 > 0 ? `近处有 ${readiness.hostilesWithin12} 只敌对生物` : '附近无敌对生物';
  }
  if (readiness.action === 'skirmish_assist') {
    return '附近存在交战目标';
  }
  switch (readiness.hardRedline) {
    case 'creeper_proximity':
      return '近处有苦力怕';
    case 'low_hp':
    case 'skirmish_low_hp':
      return '当前血量较低';
    case 'starving':
      return '当前饱食度较低';
    case 'unarmed':
      return '当前未持武器';
    case 'outnumbered':
      return readiness.hostilesWithin12 > 0 ? `附近有 ${readiness.hostilesWithin12} 只敌对生物` : '附近敌对生物较多';
    case 'ranged_without_shield':
      return '附近有远程敌对生物且无盾牌';
    default:
      return '附近有高威胁敌对生物';
  }
}

/**
 * 为 `mc-world-view` 生成单行自然中文「生存态势评估」摘要（零英文蛇形 ID、零分数耐久）。
 */
export function formatMcSurvivalReadinessSummary(input: {
  readonly inventory: InventorySummary | null;
  readonly readiness: CombatReadinessResult;
  readonly timeOfDay?: number | null;
  readonly sheltered?: boolean | null;
  readonly enclosedSheltered?: boolean | null;
  readonly indoorStatus?: IndoorStatusDiagnosis | null;
  readonly dimension?: string | null;
  readonly isRaining?: boolean;
  readonly thunderState?: number;
  readonly ownerInCombat?: boolean;
  readonly ownerName?: string | null;
}): string {
  const { inventory, readiness } = input;
  let pickSummary = '无镐';
  let rawMeatCount = 0;
  let safeFoodCount = 0;

  if (inventory !== null) {
    let bestPick: InventoryToolEntry | null = null;
    for (const tool of inventory.tools) {
      if (tool.category !== 'pickaxe') continue;
      if (bestPick === null || tool.miningLevel > bestPick.miningLevel) {
        bestPick = tool;
      }
    }
    if (bestPick !== null) {
      pickSummary = formatMcReadableName(bestPick.name, 'item');
    }
    safeFoodCount = inventory.keyMaterials.safeFoodCount;
    for (const item of inventory.items) {
      if (RAW_MEAT_ITEM_SET.has(item.name)) {
        rawMeatCount += item.count;
      }
    }
  }

  const weaponSummary =
    readiness.bestWeapon !== null
      ? formatMcReadableName(readiness.bestWeapon, 'item')
      : '空手无武器';
  const shieldSummary = readiness.shieldEquipped
    ? '副手已持盾'
    : readiness.hasShield
      ? '背包备有盾牌'
      : '无盾牌';

  let foodPart = '';
  if (inventory === null) {
    foodPart = '背包食粮暂未读取';
  } else if (safeFoodCount > 0 && rawMeatCount > 0) {
    foodPart = `熟食 ${safeFoodCount} 份，生肉 ${rawMeatCount} 份`;
  } else if (safeFoodCount > 0) {
    foodPart = `熟食 ${safeFoodCount} 份`;
  } else if (rawMeatCount > 0) {
    foodPart = `无熟食，有生肉 ${rawMeatCount} 份`;
  } else {
    foodPart = '无食物';
  }

  const dim = (input.dimension ?? '').toLowerCase();
  const normalizedTod =
    typeof input.timeOfDay === 'number' && Number.isFinite(input.timeOfDay)
      ? ((Math.floor(input.timeOfDay) % 24_000) + 24_000) % 24_000
      : null;
  const period = describeMcTimeOfDay(input.timeOfDay);
  const skyCue = describeMcSkyCue(input.timeOfDay);
  const indoorSt = input.indoorStatus;
  const isNearNightOrNight =
    normalizedTod !== null && normalizedTod >= 12_600 && normalizedTod < 22_500;
  let exposurePart = '';
  if (dim === 'nether' || dim === 'the_nether') {
    exposurePart = '当前维度：下界';
  } else if (dim === 'end' || dim === 'the_end') {
    exposurePart = '当前维度：末地';
  } else if (isNearNightOrNight && period !== null) {
    let shelterSuffix: string;
    if (indoorSt !== undefined && indoorSt !== null && indoorSt.status !== 'unknown') {
      if (indoorSt.status === 'enclosed_indoors') {
        shelterSuffix = '（封闭室内）';
      } else if (indoorSt.status === 'indoors_door_open') {
        shelterSuffix = '（室内·门未关）';
      } else if (indoorSt.status === 'not_enclosed') {
        shelterSuffix = '（仅半遮蔽·未封闭）';
      } else {
        shelterSuffix = '（户外无遮蔽）';
      }
    } else {
      shelterSuffix =
        input.enclosedSheltered === true
          ? '（封闭室内）'
          : input.sheltered === true && input.enclosedSheltered === false
            ? '（仅半遮蔽·未封闭）'
            : input.sheltered === true
              ? '（室内遮蔽）'
              : input.sheltered === false
                ? '（户外无遮蔽）'
                : '';
    }
    exposurePart = skyCue !== null ? `${period}${shelterSuffix}，${skyCue}` : `${period}${shelterSuffix}`;
  } else if (period !== null) {
    if (indoorSt !== undefined && indoorSt !== null && indoorSt.status !== 'unknown') {
      exposurePart =
        indoorSt.status === 'enclosed_indoors'
          ? `${period}（封闭遮蔽中）`
          : indoorSt.status === 'indoors_door_open'
            ? `${period}（在屋内但门未关）`
            : indoorSt.status === 'not_enclosed'
              ? `${period}（半遮蔽，未封闭）`
              : `${period}`;
    } else {
      exposurePart =
        input.enclosedSheltered === true
          ? `${period}（封闭遮蔽中）`
          : input.sheltered === true && input.enclosedSheltered === false
            ? `${period}（半遮蔽）`
            : input.sheltered === true
              ? `${period}（室内遮蔽中）`
              : `${period}`;
    }
    if (skyCue !== null) {
      exposurePart = `${exposurePart}，${skyCue}`;
    }
  }
  if (
    dim !== 'nether' &&
    dim !== 'the_nether' &&
    dim !== 'end' &&
    dim !== 'the_end' &&
    exposurePart !== '' &&
    normalizedTod !== null
  ) {
    const thunder =
      input.isRaining === true &&
      typeof input.thunderState === 'number' &&
      input.thunderState > 0;
    const sleepStart = input.isRaining === true ? 12_010 : 12_541;
    if (thunder) {
      exposurePart = `${exposurePart}（雷暴天，现可入睡）`;
    } else if (normalizedTod >= 12_000 && normalizedTod < sleepStart) {
      exposurePart = `${exposurePart}（暂未到入睡时段）`;
    } else if (normalizedTod >= sleepStart && normalizedTod < 13_000) {
      exposurePart = `${exposurePart}（现可入睡）`;
    }
  }

  const combatPart = formatCombatReadinessBriefCn(readiness);
  const ownerClean = clampMcCodepoints(input.ownerName ?? '', 24) || '主人';
  const ownerPart = input.ownerInCombat === true ? `；${ownerClean}正在交战中` : '';

  const parts = [
    `装备：${pickSummary} / ${weaponSummary} / ${shieldSummary}`,
    foodPart,
    ...(exposurePart !== '' ? [exposurePart] : []),
    `态势：${combatPart}${ownerPart}`,
  ];
  return parts.join('；');
}

/** 构造 `self.vitals` 状态槽的自然文本（不可读时返回 `null`）。 */
export function formatMcVitalsSlotText(
  vitals: BodyVitals,
  extras?: McEnvironmentExtras | null,
  options?: { readonly medium?: string | null },
): string | null {
  const parts: string[] = [];

  if (typeof vitals.health === 'number' && Number.isFinite(vitals.health)) {
    parts.push(formatMcHealthSummary(vitals.health));
  }
  if (typeof vitals.food === 'number' && Number.isFinite(vitals.food)) {
    parts.push(formatMcFoodSummary(vitals.food));
  }
  if (vitals.position !== null) {
    parts.push(
      `位置 (${Math.floor(vitals.position.x)}, ${Math.floor(vitals.position.y)}, ${Math.floor(vitals.position.z)})`,
    );
  }
  const med = options?.medium ?? null;
  if (med === 'dry_land') {
    // 站立在干地上时绝不附带冲突的「悬空/水中」标签
  } else if (med === 'shallow_water' || med === 'deep_water' || med === 'underwater') {
    parts.push('水中');
  } else if (med === 'lava') {
    parts.push('岩浆中');
  } else if (med === 'climbing') {
    parts.push('攀爬中');
  } else if (med === 'airborne') {
    parts.push('空中');
  } else if (vitals.airborne) {
    parts.push('悬空/水中');
  }

  const held = formatHeldItemBrief(extras?.heldItem ?? null);
  if (held !== null) {
    parts.push(`手持 ${held}`);
  }

  if (!isDimensionWithoutSkyCycle(extras?.dimension)) {
    const period = describeMcTimeOfDay(extras?.timeOfDay);
    if (period !== null) {
      parts.push(`天色 ${period}`);
    }
  }

  return parts.length === 0 ? null : clampUtf8Bytes(parts.join('｜'), MAX_SLOT_TEXT_BYTES);
}

function asRecord(v: Json): Record<string, Json> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return {};
  return v as Record<string, Json>;
}

function isDimensionWithoutSkyCycle(dimension: string | null | undefined): boolean {
  if (typeof dimension !== 'string') return false;
  const low = dimension.trim().toLowerCase().replace(/^minecraft:/, '');
  return low === 'the_nether' || low === 'nether' || low === 'the_end' || low === 'end';
}

/**
 * MC 状态槽与情绪叙事埋点追踪器（按实体/身体维度完全隔离）。
 */
export class McNarrativeTracker {
  readonly #slotEmitter = new SlotEmitter();
  readonly #states = new Map<string, BodyNarrativeState>();
  readonly #cooldowns: Readonly<Record<McNarrativeCategory, number>>;
  #seq = 0;

  constructor(options: McNarrativeOptions = {}) {
    this.#cooldowns = {
      ...DEFAULT_NARRATIVE_COOLDOWNS_MS,
      ...options.cooldownsMs,
    };
  }

  /**
   * 评估一次环境采样，产出需更新的 `scene.nearby` / `self.vitals` 状态槽与情绪叙事事件。
   */
  evaluateTick(input: McPerceptionTickInput): McPerceptionTickOutput {
    const scopeKey = input.scopeKey ?? input.entityId;
    const state = this.#ensureState(scopeKey);
    const narratives: McNarrativeEvent[] = [];
    const nextId = input.nextId ?? ((p: string) => this.#nextId(p));

    // ---- 1. 状态槽：scene.nearby ----
    let sceneSlot: McStateSlotUpdate | null = null;
    if (input.skipSlots !== true) {
      if (input.observed.length > 0) {
        const sceneText = clampUtf8Bytes(describeObservation(input.observed), MAX_SLOT_TEXT_BYTES);
        const decision = this.#slotEmitter.propose(scopeKey, {
          key: 'scene.nearby',
          title: '周围环境',
          text: sceneText,
          mode: 'replace',
          ttlMs: SLOT_TTL_MS,
          minIntervalMs: SLOT_MIN_INTERVAL_MS,
          nowMs: input.nowMs,
        });
        if (decision.emit) {
          sceneSlot = buildStateSlotUpdate({
            decision,
            occurredAt: input.occurredAt,
          });
        }
      } else {
        const clearDecision = this.#slotEmitter.propose(scopeKey, {
          key: 'scene.nearby',
          title: '周围环境',
          text: '',
          mode: 'clear',
          ttlMs: SLOT_TTL_MS,
          minIntervalMs: SLOT_MIN_INTERVAL_MS,
          nowMs: input.nowMs,
        });
        if (clearDecision.emit) {
          sceneSlot = buildStateSlotUpdate({
            decision: clearDecision,
            occurredAt: input.occurredAt,
          });
        }
      }
    }

    // ---- 2. 状态槽：self.vitals ----
    let vitalsSlot: McStateSlotUpdate | null = null;
    const coreVitalsReadable =
      (typeof input.vitals.health === 'number' && Number.isFinite(input.vitals.health)) ||
      (typeof input.vitals.food === 'number' && Number.isFinite(input.vitals.food)) ||
      input.vitals.position !== null;
    let vitalsReadable = coreVitalsReadable;
    if (input.skipSlots !== true) {
      const vitalsText = coreVitalsReadable ? formatMcVitalsSlotText(input.vitals, input.extras) : null;
      vitalsReadable = coreVitalsReadable && vitalsText !== null;
      const vitalsDecision = this.#slotEmitter.propose(scopeKey, {
        key: 'self.vitals',
        title: '自身状态',
        text: vitalsText ?? '',
        mode: vitalsReadable ? 'replace' : 'clear',
        ttlMs: SLOT_TTL_MS,
        minIntervalMs: SLOT_MIN_INTERVAL_MS,
        nowMs: input.nowMs,
      });
      if (vitalsDecision.emit) {
        vitalsSlot = buildStateSlotUpdate({
          decision: vitalsDecision,
          occurredAt: input.occurredAt,
          data: {
            health: input.vitals.health,
            food: input.vitals.food,
            airborne: input.vitals.airborne,
            position: input.vitals.position,
            heldItem: input.extras?.heldItem?.name ?? null,
            timeOfDay: input.extras?.timeOfDay ?? null,
          } as unknown as Json,
        });
      }
    }

    // 断线或未出生帧：核心体征不可读时绝不误报掉血或工具损坏
    if (!vitalsReadable) {
      return { sceneSlot, vitalsSlot, narratives };
    }

    // ---- 3. 叙事埋点 1：vitals.critical ----
    const health =
      typeof input.vitals.health === 'number' && Number.isFinite(input.vitals.health)
        ? input.vitals.health
        : null;
    if (health !== null) {
      const prevHealth = state.lastHealth;
      const drop = prevHealth !== null ? prevHealth - health : 0;
      const isCriticalLow = health <= 6;
      const isHeavyHit = drop >= 6;
      if (!isCriticalLow) {
        state.lowHealthNotified = false;
      }
      const shouldEmitLow = isCriticalLow && (!state.lowHealthNotified || drop >= 1);

      if ((shouldEmitLow || isHeavyHit) && this.#tryConsumeCooldown(state, 'vitals.critical', input.nowMs)) {
        if (isCriticalLow) {
          state.lowHealthNotified = true;
        }
        const heartsNow = toHalfUnitString(health);
        let text: string;
        if (isCriticalLow && isHeavyHit && prevHealth !== null) {
          text = `生命值大幅下降（从约 ${toHalfUnitString(prevHealth)} 格降至约 ${heartsNow} 格）。`;
        } else if (isCriticalLow) {
          text = `当前生命值较低（约 ${heartsNow} 格）。`;
        } else {
          text = `刚才受到重击，生命值降至约 ${heartsNow} 格。`;
        }
        narratives.push({
          id: `nar-${input.nowMs}-${nextId('n')}`,
          entityId: input.entityId,
          eventKey: `narrative:${input.entityId}:vitals.critical:${Math.round(health)}:${input.nowMs}`,
          category: 'vitals.critical',
          domain: 'vitals',
          salience: health <= 4 ? 'critical' : 'high',
          memoryHint: 'highlight',
          salienceReason: '生命危急或重伤预警',
          text,
          occurredAt: input.occurredAt,
          data: { category: 'vitals.critical', health, prevHealth, drop },
        });
      }
      state.lastHealth = health;
    }

    // ---- 4. 叙事埋点 3：tool.wear & tool.broke ----
    const curItem = input.extras?.heldItem ?? null;
    const prevItem = state.lastHeldItem;
    if (curItem !== null) {
      if (
        curItem.maxDurability !== null &&
        curItem.maxDurability > 0 &&
        curItem.durabilityUsed !== null
      ) {
        const remaining = Math.max(0, curItem.maxDurability - curItem.durabilityUsed);
        const ratio = remaining / curItem.maxDurability;
        if ((remaining <= 15 || ratio <= 0.15) && this.#tryConsumeCooldown(state, 'tool.wear', input.nowMs)) {
          const itemLabel = formatMcReadableName(curItem.name, 'item');
          narratives.push({
            id: `nar-${input.nowMs}-${nextId('n')}`,
            entityId: input.entityId,
            eventKey: `narrative:${input.entityId}:tool.wear:${curItem.name}:${remaining}:${input.nowMs}`,
            category: 'tool.wear',
            domain: 'activity',
            salience: 'high',
            memoryHint: 'highlight',
            salienceReason: '手持工具低耐久提醒',
            text: `手持的${itemLabel}耐久已低（约余 ${remaining} 次）。`,
            occurredAt: input.occurredAt,
            data: {
              category: 'tool.wear',
              item: curItem.name,
              remaining,
              maxDurability: curItem.maxDurability,
            },
          });
        }
      }
      state.lastHeldItem = {
        name: curItem.name,
        durabilityUsed: curItem.durabilityUsed,
        maxDurability: curItem.maxDurability,
      };
    } else if (prevItem !== null) {
      const stillWornInBag = input.wornToolNamesInInventory?.has(prevItem.name) === true;
      if (
        input.recentContainerInteraction !== true &&
        !stillWornInBag &&
        prevItem.maxDurability !== null &&
        prevItem.maxDurability > 0 &&
        prevItem.durabilityUsed !== null
      ) {
        const prevRemaining = Math.max(0, prevItem.maxDurability - prevItem.durabilityUsed);
        if (prevRemaining <= 5 && this.#tryConsumeCooldown(state, 'tool.broke', input.nowMs)) {
          const prevLabel = formatMcReadableName(prevItem.name, 'item');
          narratives.push({
            id: `nar-${input.nowMs}-${nextId('n')}`,
            entityId: input.entityId,
            eventKey: `narrative:${input.entityId}:tool.broke:${prevItem.name}:${input.nowMs}`,
            category: 'tool.broke',
            domain: 'activity',
            salience: 'high',
            memoryHint: 'highlight',
            salienceReason: '手持工具损坏',
            text: `哎呀，刚才手里的${prevLabel}用碎了！`,
            occurredAt: input.occurredAt,
            data: { category: 'tool.broke', broke: true, item: prevItem.name },
          });
        }
      }
      state.lastHeldItem = null;
    }

    // ---- 5. 叙事埋点 5：companion.distance ----
    const seenPlayerKeys = new Set<string>();
    for (const raw of input.observed) {
      if (raw === null || typeof raw !== 'object') continue;
      const ent = raw as ObservedEntityView;
      if (ent.category !== 'player') continue;
      if (ent.isSpectator === true || ent.gamemode === 'spectator') continue;
      const key = String(ent.handle ?? ent.displayName ?? '');
      if (key === '') continue;
      const displayName =
        sanitizeMcSingleLineText(String(ent.displayName ?? ent.handle ?? '同伴')) || '同伴';
      seenPlayerKeys.add(key);

      const dist = typeof ent.distance === 'number' && Number.isFinite(ent.distance) ? ent.distance : null;
      const tracked = state.trackedPlayers.get(key);

      if (dist !== null) {
        if (tracked === undefined) {
          state.trackedPlayers.set(key, {
            displayName,
            lastDistance: dist,
            wasClose: dist <= COMPANION_CLOSE_DIST,
            lastSeenMs: input.nowMs,
          });
        } else {
          tracked.displayName = displayName;
          tracked.lastSeenMs = input.nowMs;
          if (tracked.wasClose && dist >= COMPANION_FAR_DIST) {
            if (this.#tryConsumeCooldown(state, 'companion.distance', input.nowMs)) {
              tracked.wasClose = false;
              narratives.push({
                id: `nar-${input.nowMs}-${nextId('n')}`,
                entityId: input.entityId,
                eventKey: `narrative:${input.entityId}:companion.far:${key}:${Math.round(dist)}:${input.nowMs}`,
                category: 'companion.distance',
                domain: 'social',
                salience: 'high',
                memoryHint: 'highlight',
                salienceReason: '同伴距离过远提醒',
                text: `${displayName} 走得有点远了（现在离我大概 ${Math.round(dist)} 格），小心别走散啦！`,
                occurredAt: input.occurredAt,
                data: { category: 'companion.distance', kind: 'far', player: displayName, distance: dist },
              });
            }
          } else if (!tracked.wasClose && dist <= COMPANION_RECLOSE_DIST) {
            tracked.wasClose = true;
          }
          tracked.lastDistance = dist;
        }
      }
    }

    for (const [key, tracked] of state.trackedPlayers) {
      if (seenPlayerKeys.has(key)) continue;
      if (tracked.wasClose) {
        if (this.#tryConsumeCooldown(state, 'companion.distance', input.nowMs)) {
          tracked.wasClose = false;
          narratives.push({
            id: `nar-${input.nowMs}-${nextId('n')}`,
            entityId: input.entityId,
            eventKey: `narrative:${input.entityId}:companion.lost:${key}:${input.nowMs}`,
            category: 'companion.distance',
            domain: 'social',
            salience: 'high',
            memoryHint: 'highlight',
            salienceReason: '同伴脱离视野提醒',
            text: `${tracked.displayName} 突然跑出我的视线了，我先留意一下周围动静。`,
            occurredAt: input.occurredAt,
            data: { category: 'companion.distance', kind: 'lost', player: tracked.displayName },
          });
        }
      }
    }

    this.#pruneTrackedPlayers(state, seenPlayerKeys, input.nowMs);

    // ---- 6. 叙事埋点 6：world.dusk / world.dawn / world.insomnia（下界/末地无昼夜循环）----
    if (input.extras?.isSleeping === true) {
      state.daysSinceLastSleep = 0;
      state.sleptInCycle = true;
    }
    const duskNow = isDimensionWithoutSkyCycle(input.extras?.dimension)
      ? null
      : isDuskOrNight(input.extras?.timeOfDay);
    if (duskNow !== null) {
      if (state.wasNightOrDusk === false && duskNow === true) {
        if (this.#tryConsumeCooldown(state, 'world.dusk', input.nowMs)) {
          narratives.push({
            id: `nar-${input.nowMs}-${nextId('n')}`,
            entityId: input.entityId,
            eventKey: `narrative:${input.entityId}:world.dusk:${input.extras?.day ?? 0}:${input.nowMs}`,
            category: 'world.dusk',
            domain: 'world',
            salience: 'high',
            memoryHint: 'highlight',
            salienceReason: '入夜天黑预警',
            text: '太阳沉到地平线附近，天色明显暗下来了。',
            occurredAt: input.occurredAt,
            data: {
              category: 'world.dusk',
              timeOfDay: input.extras?.timeOfDay ?? null,
              day: input.extras?.day ?? null,
            },
          });
        }
        if (state.daysSinceLastSleep >= 3 && this.#tryConsumeCooldown(state, 'world.insomnia', input.nowMs)) {
          narratives.push({
            id: `nar-${input.nowMs}-${nextId('n')}`,
            entityId: input.entityId,
            eventKey: `narrative:${input.entityId}:world.insomnia:${state.daysSinceLastSleep}:${input.nowMs}`,
            category: 'world.insomnia',
            domain: 'world',
            salience: 'high',
            memoryHint: 'highlight',
            salienceReason: '连续未眠幻翼预警',
            text: `已经连续约 ${state.daysSinceLastSleep} 天没睡过觉了，夜里在露天待久了可能会引来幻翼，记得找床睡一觉。`,
            occurredAt: input.occurredAt,
            data: {
              category: 'world.insomnia',
              daysSinceLastSleep: state.daysSinceLastSleep,
              timeOfDay: input.extras?.timeOfDay ?? null,
            },
          });
        }
      } else if (state.wasNightOrDusk === true && duskNow === false) {
        if (!state.sleptInCycle) {
          state.daysSinceLastSleep += 1;
        }
        state.sleptInCycle = false;
        if (this.#tryConsumeCooldown(state, 'world.dawn', input.nowMs)) {
          narratives.push({
            id: `nar-${input.nowMs}-${nextId('n')}`,
            entityId: input.entityId,
            eventKey: `narrative:${input.entityId}:world.dawn:${input.extras?.day ?? 0}:${input.nowMs}`,
            category: 'world.dawn',
            domain: 'world',
            salience: 'high',
            memoryHint: 'milestone',
            salienceReason: '天亮黎明通知',
            text: '天亮了，东方渐渐放晴，夜间危险敌怪正在散去或被阳光灼烧。',
            occurredAt: input.occurredAt,
            data: {
              category: 'world.dawn',
              timeOfDay: input.extras?.timeOfDay ?? null,
              day: input.extras?.day ?? null,
              daysSinceLastSleep: state.daysSinceLastSleep,
            },
          });
        }
      }
      state.wasNightOrDusk = duskNow;
    }

    return { sceneSlot, vitalsSlot, narratives };
  }

  /**
   * 叙事埋点 2：把反射脱险执行结果转译成自然语言情绪事件（绝不透出内部 ID）。
   */
  recordReflexOutcome(input: McReflexNarrativeInput): McNarrativeEvent | null {
    if (input.channelId === 'on-player-approach' || input.candidateId === 'look-source') {
      return null;
    }
    if (!input.executed || input.outcome === 'interrupted') {
      return null;
    }

    let text: string | null = null;
    const succeeded = input.outcome === 'success';
    const hasExplicitCause =
      (typeof input.damageType === 'string' && input.damageType !== '') ||
      (typeof input.sourceName === 'string' && input.sourceName !== '') ||
      (typeof input.directSourceName === 'string' && input.directSourceName !== '');
    if (input.candidateId === 'retreat-step' && succeeded) {
      if (hasExplicitCause) {
        const causeCn = formatDamageCauseCn(input.damageType, input.sourceName, input.directSourceName);
        text = `因${causeCn}受到波及，自动触发后退避让。`;
      } else if (input.sourceClass === 'hostileMob') {
        text =
          input.trigger === 'damaged' || input.channelId === 'on-damaged'
            ? '受到敌对生物攻击，自动触发后退拉开距离。'
            : '敌对生物靠近，自动触发后退拉开距离。';
      } else if (input.sourceClass === 'player') {
        text = '受到攻击，自动触发后退一步。';
      } else {
        text = '受到伤害，自动触发后退。';
      }
    } else if (input.candidateId === 'guard-hold' && succeeded) {
      text = '自动触发格挡/戒备姿态。';
    } else if (input.candidateId === 'retreat-step' && input.outcome === 'failure') {
      text = '自动后退受地形阻挡，未能退开。';
    }

    if (text === null) return null;

    const scopeKey = input.scopeKey ?? input.entityId;
    const state = this.#ensureState(scopeKey);
    if (!this.#tryConsumeCooldown(state, 'reflex.escape', input.nowMs)) {
      return null;
    }

    const nextId = input.nextId ?? ((p: string) => this.#nextId(p));
    return {
      id: `nar-${input.nowMs}-${nextId('n')}`,
      entityId: input.entityId,
      eventKey: `narrative:${input.entityId}:reflex.escape:${input.channelId}:${input.nowMs}`,
      category: 'reflex.escape',
      domain: 'vitals',
      salience: 'high',
      memoryHint: 'highlight',
      salienceReason: '受惊或挨打后的反射脱险',
      text,
      occurredAt: input.occurredAt,
      data: {
        category: 'reflex.escape',
        channelId: input.channelId,
        sourceClass: input.sourceClass,
        trigger: input.trigger,
        succeeded,
        retreatedDistance: input.retreatedDistance ?? null,
      },
    };
  }

  /**
   * 叙事埋点 4：把陪伴活动 / 行动脚本的终态转译为自然语言汇报。
   */
  recordActivityOutcome(input: McActivityNarrativeInput): McNarrativeEvent | null {
    if (input.state === 'cancelled') return null;

    const out = asRecord(input.output);
    const status = typeof out['status'] === 'string' ? out['status'] : '';
    const normalizedName = input.behaviorName.replace(/_/g, '-');
    let text: string | null = null;

    switch (normalizedName) {
      case 'mine-visible-block': {
        if (input.state === 'outcome-unknown') {
          text = '刚才敲完那块方块但状态不太确定，我先停手确认一下。';
        } else if (input.state === 'succeeded') {
          const target = asRecord(out['target'] ?? null);
          const rawBlock =
            typeof out['blockName'] === 'string' && out['blockName'] !== ''
              ? out['blockName']
              : typeof target['block'] === 'string' && target['block'] !== ''
                ? target['block']
                : typeof out['block'] === 'string' && out['block'] !== ''
                  ? out['block']
                  : '';
          const block = rawBlock !== '' ? formatMcReadableName(rawBlock, 'block') : '方块';
          const minedCount =
            typeof out['minedCount'] === 'number' && Number.isFinite(out['minedCount'])
              ? Math.max(0, Math.floor(out['minedCount']))
              : null;
          const requestedCount =
            typeof out['requestedCount'] === 'number' && Number.isFinite(out['requestedCount'])
              ? Math.max(1, Math.floor(out['requestedCount']))
              : null;
          if (minedCount !== null && requestedCount !== null && requestedCount > 1) {
            text =
              status === 'partial' || status === 'partial_outcome_unknown' || minedCount < requestedCount
                ? `连续采集了 ${minedCount}/${requestedCount} 块${block}（余下暂未完全采齐）。`
                : `已经连续采齐 ${minedCount}/${requestedCount} 块${block}啦。`;
          } else {
            text = `顺手把眼前那块${block}挖掉啦。`;
          }
        } else if (input.state === 'failed') {
          const reasonCn = formatMcOutcomeReason(
            typeof out['reason'] === 'string' ? out['reason'] : '',
            typeof out['detail'] === 'string' ? out['detail'] : null,
          );
          text = reasonCn !== null
            ? `刚才想挖眼前那块方块，但是没有成功：${reasonCn}。`
            : '刚才想挖眼前那块方块，不过没够着或者挖不动。';
        }
        break;
      }

      case 'dig-blocks': {
        const dugCount =
          typeof out['dugCount'] === 'number' && Number.isFinite(out['dugCount'])
            ? Math.max(0, Math.floor(out['dugCount']))
            : 0;
        const dropsPicked =
          typeof out['dropsPicked'] === 'number' && Number.isFinite(out['dropsPicked'])
            ? Math.max(0, Math.floor(out['dropsPicked']))
            : 0;
        const alreadyClearCount =
          typeof out['alreadyClearCount'] === 'number' && Number.isFinite(out['alreadyClearCount'])
            ? Math.max(0, Math.floor(out['alreadyClearCount']))
            : 0;
        const remainingDropsNearby =
          typeof out['remainingDropsNearby'] === 'number' && Number.isFinite(out['remainingDropsNearby'])
            ? Math.max(0, Math.floor(out['remainingDropsNearby']))
            : 0;
        const remainingDropNamesRaw = Array.isArray(out['remainingDropNames']) ? out['remainingDropNames'] : [];
        const remainingDropLabels = remainingDropNamesRaw
          .filter((n): n is string => typeof n === 'string' && n.trim() !== '')
          .slice(0, 3)
          .map((n) => formatMcReadableName(n, 'item'));
        const remainingNote =
          remainingDropsNearby > 0
            ? `；注意附近地上还留有 ${remainingDropsNearby} 处未拾取的掉落物${remainingDropLabels.length > 0 ? `（${remainingDropLabels.join('、')}）` : ''}`
            : '';
        const dropNote =
          dropsPicked > 0
            ? `（顺手拾取了 ${dropsPicked} 处掉落物）`
            : '（未拾取到掉落物）';
        const exposedOresRaw = Array.isArray(out['exposedOres']) ? out['exposedOres'] : [];
        const exposedOreLabels: string[] = [];
        const seenExposedKeys = new Set<string>();
        const oreScanLimit = Math.min(exposedOresRaw.length, 32);
        for (let oi = 0; oi < oreScanLimit; oi += 1) {
          const item = exposedOresRaw[oi];
          if (item === null || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const ox = typeof rec['x'] === 'number' && Number.isFinite(rec['x']) ? Math.floor(rec['x']) : null;
          const oy = typeof rec['y'] === 'number' && Number.isFinite(rec['y']) ? Math.floor(rec['y']) : null;
          const oz = typeof rec['z'] === 'number' && Number.isFinite(rec['z']) ? Math.floor(rec['z']) : null;
          const oName = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
          if (ox === null || oy === null || oz === null || oName === '') continue;
          const k = `${ox},${oy},${oz}`;
          if (seenExposedKeys.has(k)) continue;
          seenExposedKeys.add(k);
          const readableOre = clampMcCodepoints(formatMcReadableName(oName, 'block'), 32);
          exposedOreLabels.push(`${readableOre}(${ox},${oy},${oz})`);
          if (exposedOreLabels.length >= 4) break;
        }
        const exposedOreNote =
          exposedOreLabels.length > 0 ? `；刚敲开露出矿石：${exposedOreLabels.join('、')}` : '';
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const detail = typeof out['detail'] === 'string' && out['detail'] !== '' ? out['detail'] : null;

        if (input.state === 'outcome-unknown') {
          text = '刚才挖掘方块后状态不太确定，我先停手核对一下现场。';
        } else if (input.state === 'succeeded') {
          if (status === 'escaped' || out['escaped'] === true) {
            text = `已经顺利从坑里脱困出来啦${remainingNote}${exposedOreNote}。`;
          } else if (status === 'ore_exposed' && exposedOreLabels.length > 0) {
            text = `掘进中发现新露出的矿石：${exposedOreLabels.join('、')}（共挖掉 ${dugCount} 块方块${dropsPicked > 0 ? `，顺手拾取 ${dropsPicked} 处掉落物` : ''}）${remainingNote}。`;
          } else if (dugCount === 0 && alreadyClearCount > 0) {
            text = `目标区域本来就已经清空了（跳过 ${alreadyClearCount} 处空气格）${remainingNote}${exposedOreNote}。`;
          } else {
            text = `挖掘完成了 ${dugCount} 块方块${dropNote}${remainingNote}${exposedOreNote}。`;
          }
        } else if (input.state === 'failed') {
          const reasonCn = formatMcOutcomeReason(reason, detail);
          if (dugCount > 0 || status === 'partial') {
            text = `挖掘只完成了一部分，共挖掉 ${dugCount} 块方块${dropNote}${reasonCn !== null ? `，其余遇阻：${reasonCn}` : ''}${remainingNote}${exposedOreNote}。`;
          } else {
            text =
              reasonCn !== null
                ? `这次挖掘没有完成：${reasonCn}${remainingNote}${exposedOreNote}。`
                : `这次挖掘没能顺利完成${remainingNote}${exposedOreNote}。`;
          }
        }
        break;
      }

      case 'collect-drops': {
        const collected = typeof out['collected'] === 'number' ? out['collected'] : 0;
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const dropStatus =
          status !== ''
            ? status
            : reason === 'no_drops_nearby'
              ? 'no-drops'
              : reason === 'inventory_full' || reason === 'pickup_blocked'
                ? 'pickup-blocked'
                : reason === 'hostile_nearby'
                  ? (collected > 0 ? 'partial' : 'hostile-nearby')
                  : reason === 'all_collected'
                    ? 'collected'
                    : '';
        if (dropStatus === 'collected') {
          text = `地上的掉落物差不多捡完了（一共捡了 ${collected} 处）。`;
        } else if (dropStatus === 'partial') {
          text = `先捡了 ${collected} 处掉落物，剩下的好像过不去或者捡不起来了。`;
        } else if (dropStatus === 'no-drops') {
          text = '附近地上看了一圈，没有发现掉落物。';
        } else if (reason === 'inventory_full') {
          text = '背包装满了，附近掉落物暂时捡不进来，可以先存箱或整理背包。';
        } else if (dropStatus === 'pickup-blocked') {
          text = '走到掉落物旁边了但没捡起来，可能是背包满了或者还没法拾取。';
        } else if (dropStatus === 'unreachable') {
          text = '想去捡地上的掉落物，不过路被挡住没过去。';
        } else if (dropStatus === 'hostile-nearby') {
          text = '附近有危险生物，我先避让了一下没去捡掉落物。';
        } else if (input.state === 'failed') {
          text = '想去捡地上的掉落物，不过路被挡住没过去。';
        }
        break;
      }

      case 'goto-position': {
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        if (input.state === 'succeeded') {
          text = '已经到达指定位置啦。';
        } else if (input.state === 'failed') {
          text =
            reason === 'out_of_autonomy_radius'
              ? '那个位置超出当前活动安全范围了，没法直接走过去。'
              : reason === 'invalid_position'
                ? '目标坐标参数无效，没法开始前往。'
                : reason === 'fence_gate_blocked'
                  ? '目标在围栏或栅栏门内，常规寻路默认不经过围栏（如明确要进去请传 allowFenceGates: true 或先用 interact_block 开门）。'
                  : reason === 'protected_player_structure' ||
                    reason === 'protected_zone' ||
                    reason === 'functional_anchor' ||
                    reason === 'artificial_building' ||
                    reason === 'footing_support'
                  ? '目标路线涉及玩家受保护建筑或支撑结构，我先停下避免破坏。'
                  : reason === 'target_blacklisted'
                    ? '那个目标坐标连续几次没能走过去，我先暂时停下并换个落脚点。'
                    : reason === 'target_not_dry_land' || reason === 'require_dry_land_not_met'
                      ? '终点附近还是深水或找不到干燥落脚点，我先停下来重新规划上岸路。'
                      : reason === 'timeout' || reason === 'path_timeout' || reason === 'step_timeout'
                        ? '赶往指定位置超时还没走到，我先停下来看看路况。'
                        : '前往指定位置的路上被挡住了，得先绕一下或搭个路。';
        }
        break;
      }

      case 'drop-to-player': {
        const rawItem = typeof out['itemName'] === 'string' && out['itemName'] !== '' ? out['itemName'] : '';
        const item = rawItem !== '' ? formatMcReadableName(rawItem, 'item') : '物品';
        const cnt = typeof out['droppedCount'] === 'number' ? out['droppedCount'] : 0;
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        if (input.state === 'outcome-unknown') {
          text = `我试着把${item}丢给你，但还没收到背包扣除确认，先核对一下地面或背包。`;
        } else if (input.state === 'succeeded') {
          text = `已经把${item}（${cnt} 个）递给你啦。`;
        } else if (input.state === 'failed') {
          text =
            reason === 'item_not_in_inventory'
              ? `背包里现在没有${item}可以递给你。`
              : reason === 'invalid_item_name' || reason === 'invalid_drop_count'
                ? `要递交的物品或数量不太对（${item}）。`
                : reason === 'player_not_found'
                  ? `附近暂时找不到要递给他的玩家，没能把${item}交出去。`
                  : reason === 'player_moved_too_far'
                    ? `走过去时你移动离远了，没把${item}递过去。`
                    : reason === 'fence_gate_blocked'
                      ? `对方在围栏或栅栏门内，常规寻路默认不经过围栏，没把${item}递过去（如需进去请传 allowFenceGates: true）。`
                      : reason === 'out_of_autonomy_radius'
                      ? `对方超出了当前安全活动范围，没法过去递交${item}。`
                      : reason.startsWith('drop_') || reason === 'toss_primitive_unavailable'
                        ? `走到你身边了但把${item}丢出来时没成功，稍后再试一下。`
                        : `想把${item}递过去，但没能走到你身边。`;
        }
        break;
      }

      case 'sleep-in-bed': {
        if (status === 'woke_morning') {
          text = '睡了个好觉，天亮起床啦！';
        } else if (status === 'sleeping_waiting_other_players') {
          text = '我已经先躺到床上啦，等你也一起睡就能跳到天亮～';
        } else if (status === 'sleeping') {
          text = '已经在床上躺好休息啦。';
        } else if (status === 'woke_up') {
          text = '我已经从床上醒来起身了。';
        } else if (status === 'woke_by_threat') {
          text = '刚睡着就感觉旁边有怪物靠近，我先爬起来警戒了！';
        } else if (input.state === 'failed') {
          const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
          if (reason === 'no_bed_found') {
            text = '附近没找到空闲的床铺可以过夜。';
          } else if (reason === 'explosive_bed_dimension') {
            text = '非主世界或未知维度不能睡觉，会直接炸床的！';
          } else if (reason === 'not_night_or_thunderstorm') {
            const rawDetail = typeof out['detail'] === 'string' ? out['detail'].trim() : '';
            text =
              rawDetail !== ''
                ? rawDetail.endsWith('。') || rawDetail.endsWith('！') || rawDetail.endsWith('～')
                  ? rawDetail
                  : `${rawDetail}。`
                : '现在既不是夜晚也不是雷暴，暂时还睡不了觉。';
          } else if (reason === 'monsters_nearby') {
            const rawDetail = typeof out['detail'] === 'string' ? out['detail'].trim() : '';
            text =
              rawDetail !== ''
                ? rawDetail.endsWith('。') || rawDetail.endsWith('！') || rawDetail.endsWith('～')
                  ? rawDetail
                  : `${rawDetail}。`
                : '附近还有敌对怪物在徘徊，现在没法安心入睡。';
          } else if (reason === 'bed_occupied') {
            text = '附近的床铺已经被占用了，没法躺进去。';
          } else if (reason === 'bed_too_far') {
            text = '床铺离得太远或路径受阻，没能靠过去入睡。';
          } else if (reason === 'not_a_bed') {
            text = '指定坐标上的方块不是床，没法躺在那里入睡。';
          } else if (reason === 'invalid_position') {
            text = '目标床位坐标无效，没法前往入睡。';
          } else if (reason === 'iron_door_blocked') {
            text = '前往床铺的路上被铁门挡住了，没法手动推开。';
          } else if (reason === 'fence_gate_blocked') {
            text = '床铺在围栏或栅栏门内，常规寻路默认不经过围栏。';
          } else if (reason === 'out_of_autonomy_radius') {
            text = '床铺超出了当前安全活动范围，没法走过去。';
          } else if (reason === 'bed_unreachable' || reason === 'no_path' || reason === 'obstacle_in_path') {
            text = '前往床铺的路径受阻，没能走到床边入睡。';
          } else {
            const reasonCn = formatMcOutcomeReason(
              reason,
              typeof out['detail'] === 'string' ? out['detail'] : null,
            );
            text = reasonCn !== null ? `暂时没法在床上入睡：${reasonCn}。` : '暂时没法在床上入睡，先留意周围安全吧。';
          }
        }
        break;
      }

      case 'gather': {
        const collectedRaw = out['gathered'] ?? out['collected'];
        const collected = typeof collectedRaw === 'number' ? collectedRaw : 0;
        const stopReasonRaw = out['reason'] ?? out['stopReason'];
        const stopReason = typeof stopReasonRaw === 'string' ? stopReasonRaw : '';
        if (stopReason === 'inventory_low' || stopReason === 'inventory_full') {
          text = `背包快装满了，这次一共采到了 ${collected} 块材料先歇一下。`;
        } else if (stopReason === 'insufficient_tool_tier') {
          text = '面前的矿石需要更高级的工具才能开采，得先升级一下镐子。';
        } else if (input.state === 'failed') {
          text = '这轮采集暂时没法继续往下采了，我先停下来看看情况。';
        }
        break;
      }

      case 'accompany': {
        if (input.state === 'failed') {
          text = '刚才伴随巡游中途停下了，我重新确认一下周围环境。';
        }
        break;
      }

      case 'seek-attention': {
        if (input.state === 'failed') {
          text = '刚才想过去找你示意，不过中途被阻断了。';
        }
        break;
      }

      case 'follow-player': {
        if (input.state === 'failed' || status === 'target_lost') {
          const rawTarget = typeof out['target'] === 'string' ? sanitizeMcSingleLineText(out['target']) : '';
          const target = rawTarget !== '' ? rawTarget : '你';
          text = `刚才想跟紧 ${target}，但好像被地形挡住或目标脱离视线没追上。`;
        }
        break;
      }

      case 'approach-player': {
        if (input.state === 'failed') {
          const rawTarget = typeof out['target'] === 'string' ? sanitizeMcSingleLineText(out['target']) : '';
          const target = rawTarget !== '' ? rawTarget : '你';
          text = `想走过去找 ${target}，但路上卡住没能靠近。`;
        }
        break;
      }

      case 'craft-item': {
        const rawItem = typeof out['itemName'] === 'string' && out['itemName'] !== '' ? out['itemName'] : '';
        const item = rawItem !== '' ? formatMcReadableName(rawItem, 'item') : '工具';
        const cnt = typeof out['craftedCount'] === 'number' ? out['craftedCount'] : 0;
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const detail = typeof out['detail'] === 'string' && out['detail'] !== '' ? out['detail'] : '';
        const isRepair = out['mode'] === 'repair';
        if (isRepair) {
          if (input.state === 'succeeded') {
            const rem = typeof out['resultRemainingDurability'] === 'number' ? out['resultRemainingDurability'] : null;
            const max = typeof out['maxDurability'] === 'number' ? out['maxDurability'] : null;
            const durNote = rem !== null ? (max !== null ? `（耐久恢复到 ${rem}/${max}）` : `（剩余耐久 ${rem}）`) : '';
            text = `已经把两件受损的${item}在背包 2×2 合成格二合一修复${durNote}啦。`;
          } else if (input.state === 'failed') {
            const reasonText = formatMcOutcomeReason(reason, detail);
            text = reasonText !== null ? `2×2 二合一修复${item !== '工具' ? item : ''}没成功：${reasonText}。` : '2×2 二合一修复暂时没成功。';
          }
          break;
        }
        const craftItemLabel = rawItem !== '' ? item : '物品';
        if (input.state === 'succeeded') {
          text = `已经自力合成好${craftItemLabel}${cnt > 0 ? `（×${cnt}）` : ''}啦。`;
        } else if (input.state === 'outcome-unknown') {
          text = `刚才试着合成${craftItemLabel}但结果还不确定，我先核对一下背包里的实际数量。`;
        } else if (input.state === 'failed') {
          if (reason === 'missing_ingredients') {
            const missArr = Array.isArray(out['missing']) ? out['missing'] : [];
            const firstMiss = missArr.length > 0 ? asRecord(missArr[0] ?? null) : null;
            const missHint =
              firstMiss !== null && typeof firstMiss['item'] === 'string'
                ? `（缺${formatMcReadableName(firstMiss['item'], 'item')}，还差 ${typeof firstMiss['missing'] === 'number' ? firstMiss['missing'] : '?'} 个）`
                : '';
            text = `手头材料还不够合成${craftItemLabel}${missHint}。`;
          } else if (reason === 'needs_crafting_table') {
            text = `合成${craftItemLabel}需要工作台，但附近还没找到也还没放下来。`;
          } else if (reason === 'craft_timeout' || reason === 'craft_result_not_in_inventory') {
            text = `合成${craftItemLabel}时背包同步超时或产物没及时进包（并非没有合成能力），可以再试一次。`;
          } else {
            const reasonText = formatMcOutcomeReason(reason, detail);
            text = reasonText !== null ? `合成${craftItemLabel}暂时没成功：${reasonText}。` : `合成${craftItemLabel}暂时没成功。`;
          }
        }
        break;
      }

      case 'ensure-tools': {
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const detail = typeof out['detail'] === 'string' && out['detail'] !== '' ? out['detail'] : '';
        const missingSummary = typeof out['missingSummary'] === 'string' ? out['missingSummary'] : '';
        const equippedPick =
          typeof out['equippedPickaxe'] === 'string' && out['equippedPickaxe'] !== ''
            ? formatMcReadableName(out['equippedPickaxe'], 'item')
            : '';
        const craftedRaw = Array.isArray(out['crafted']) ? out['crafted'] : [];
        const craftedNames = craftedRaw
          .map((c) => asRecord(c)['itemName'])
          .filter((n): n is string => typeof n === 'string' && n !== '')
          .map((n) => formatMcReadableName(n, 'item'));
        if (input.state === 'succeeded') {
          if (craftedNames.length > 0) {
            text = `已经自力制作好工具：${craftedNames.join('、')}${equippedPick ? `，并顺手拿上了${equippedPick}` : ''}。`;
          } else {
            text = `手头工具已经够用${equippedPick ? `，当前手持${equippedPick}` : ''}。`;
          }
        } else if (input.state === 'failed') {
          if (reason === 'missing_materials' || reason === 'missing_ingredients') {
            const cleanMissing = missingSummary !== '' ? sanitizeMcHumanText(missingSummary) : '';
            text = `当前材料还不够制作或升级工具${cleanMissing !== '' ? `（${cleanMissing}）` : ''}，需要先补点原木或矿石。`;
          } else if (
            reason === 'craft_timeout' ||
            reason === 'craft_result_not_in_inventory' ||
            reason === 'craft_previous_in_flight'
          ) {
            text = '刚才自主做工具时遇到背包同步异常，并非没有合成能力，稍后重试即可。';
          } else if (
            reason === 'needs_crafting_table' ||
            reason === 'place_table_failed' ||
            reason === 'cannot_reach_crafting_table'
          ) {
            text = '升级工具需要工作台，但放置或靠近工作台时没成功。';
          } else {
            const reasonText = formatMcOutcomeReason(reason, detail);
            text = reasonText !== null ? `自力制作或升级工具没成功：${reasonText}。` : '自力制作或升级工具暂时没成功。';
          }
        }
        break;
      }

      case 'place-utility': {
        const rawItem = typeof out['itemName'] === 'string' && out['itemName'] !== '' ? out['itemName'] : '';
        const item = rawItem !== '' ? formatMcReadableName(rawItem, 'item') : '功能方块';
        const coords = formatMcBlockCoords(out['position']);
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const detail = typeof out['detail'] === 'string' && out['detail'] !== '' ? out['detail'] : '';
        if (input.state === 'succeeded') {
          text =
            out['reused'] === true
              ? `附近已有可用的${item}${coords ? `（位于 ${coords}）` : ''}，已经直接走过去复用啦。`
              : `已经${coords ? `在 ${coords} ` : ''}把${item}稳妥放好啦。`;
        } else if (input.state === 'outcome-unknown') {
          text = `刚才放${item}时状态不太确定，我先确认一下目标方块。`;
        } else if (input.state === 'failed') {
          const reasonText = formatMcOutcomeReason(reason, detail);
          text = `没能放下${item}${reasonText !== null ? `（${reasonText}）` : ''}。`;
        }
        break;
      }

      case 'place-torches': {
        const placedCount = typeof out['placedCount'] === 'number' ? out['placedCount'] : 0;
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        if (input.state === 'succeeded') {
          text =
            status === 'well_lit'
              ? '周围亮度本来就挺足的，不用额外再插火把啦。'
              : `在附近暗处安全插好了 ${placedCount} 支火把。`;
        } else if (input.state === 'failed') {
          if (reason === 'missing_torch') {
            text = '背包里没有火把，没法过去插火把照明。';
          } else if (reason === 'out_of_autonomy_radius') {
            text = '目标照明区域超出了安全活动半径，先停下没再往前放。';
          } else {
            const reasonCn = formatMcOutcomeReason(
              reason,
              typeof out['detail'] === 'string' ? out['detail'] : null,
            );
            text = `这次插火把没能顺利完成${reasonCn !== null ? `：${reasonCn}` : ''}。`;
          }
        }
        break;
      }

      case 'guard': {
        if (input.state === 'failed') {
          text = '刚刚警戒护卫时遇到阻碍或血量吃紧，先退回留意状况。';
        }
        break;
      }

      case 'forage': {
        const harvested = typeof out['harvestedCount'] === 'number' ? out['harvestedCount'] : 0;
        const replanted = typeof out['replantedCount'] === 'number' ? out['replantedCount'] : 0;
        const hunted = typeof out['huntedCount'] === 'number' ? out['huntedCount'] : 0;
        const cooked = typeof out['cookedCount'] === 'number' ? out['cookedCount'] : 0;
        if (input.state === 'succeeded') {
          if (harvested > 0 || cooked > 0 || hunted > 0) {
            const parts: string[] = [];
            if (harvested > 0) {
              parts.push(`收了 ${harvested} 处成熟作物${replanted > 0 ? `（自动补种了 ${replanted} 处）` : ''}`);
            }
            if (hunted > 0) {
              parts.push(`野外打猎了 ${hunted} 次`);
            }
            if (cooked > 0) {
              parts.push(`生火烤熟了 ${cooked} 份肉食`);
            }
            text = `这轮一共${parts.join('，')}。`;
          } else {
            text = '这轮觅食巡查先告一段落啦。';
          }
        } else if (input.state === 'failed') {
          const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
          text =
            reason === 'no_food_source_nearby'
              ? '周围巡查了一圈暂无成熟作物或可猎野生动物，我先回来待机。'
              : '刚才去收作物或外出觅食时路上受阻了，先停下来看看。';
        }
        break;
      }

      case 'scout': {
        const waypoints = typeof out['waypointsVisited'] === 'number' ? out['waypointsVisited'] : 0;
        const hostiles = typeof out['hostileMaxSeen'] === 'number' ? out['hostileMaxSeen'] : 0;
        if (input.state === 'succeeded') {
          text = `周边侦察这一轮走完了（踩点 ${waypoints} 处，最多发现 ${hostiles} 只敌对生物）。`;
        } else if (input.state === 'failed') {
          text = '周边侦察中途路线受阻，我先停下回看周围情况。';
        }
        break;
      }

      case 'store-or-fetch-chest': {
        const containerZh = formatMcContainerTypeName(
          typeof out['containerType'] === 'string' ? out['containerType'] : 'chest',
        );
        const coords = formatMcBlockCoords(out['position']);
        const coordMid = coords !== '' ? ` ${coords}` : '';
        const coordStart = coords !== '' ? `${coords}的` : '';
        const modeRaw =
          typeof out['mode'] === 'string'
            ? out['mode']
            : typeof out['action'] === 'string'
              ? out['action']
              : '';
        const transferredRaw = Array.isArray(out['transferred']) ? out['transferred'] : [];
        const transferredEntries = transferredRaw
          .map((e) => {
            const rec = asRecord(e ?? null);
            const name = typeof rec['itemName'] === 'string' ? rec['itemName'] : '';
            const cnt =
              typeof rec['moved'] === 'number'
                ? rec['moved']
                : typeof rec['count'] === 'number'
                  ? rec['count']
                  : 0;
            return name !== '' && cnt > 0 ? { itemName: name, count: cnt } : null;
          })
          .filter((e): e is { readonly itemName: string; readonly count: number } => e !== null);
        const firstPartialReason = (() => {
          for (const entry of transferredRaw) {
            const rec = asRecord(entry ?? null);
            const r = typeof rec['reason'] === 'string' ? rec['reason'].trim() : '';
            if (r !== '') return r;
          }
          return '';
        })();
        const requestedItemsRaw = Array.isArray(out['items']) ? out['items'] : [];
        const requestedEntries = requestedItemsRaw
          .map((e) => {
            const rec = asRecord(e ?? null);
            const name = typeof rec['itemName'] === 'string' ? rec['itemName'] : '';
            const cnt = typeof rec['count'] === 'number' ? rec['count'] : 0;
            return name !== '' ? { itemName: name, count: cnt > 0 ? cnt : 1 } : null;
          })
          .filter((e): e is { readonly itemName: string; readonly count: number } => e !== null);
        const singleItem = typeof out['itemName'] === 'string' ? out['itemName'] : '';
        const singleCount = typeof out['totalCount'] === 'number' ? out['totalCount'] : 0;
        const itemsText =
          transferredEntries.length > 0
            ? formatMcItemCountList(transferredEntries)
            : singleItem !== ''
              ? `${formatMcReadableItemName(singleItem)}${singleCount > 0 ? `×${singleCount}` : ''}`
              : requestedEntries.length > 0
                ? formatMcItemCountList(requestedEntries.slice(0, 5))
                : '物品';
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';

        if (input.state === 'outcome-unknown') {
          text = `刚才操作${coordMid}的${containerZh}（${itemsText}）后还没收到最新确认，我先核对一下。`;
        } else if (input.state === 'succeeded') {
          if (modeRaw === 'inspect' || status === 'inspected') {
            const inspected = formatMcItemArraySummary(out['items'], 10);
            const slotsTotal = typeof out['slotsTotal'] === 'number' ? out['slotsTotal'] : null;
            const emptySlots = typeof out['emptySlots'] === 'number' ? out['emptySlots'] : null;
            const slotNote =
              slotsTotal !== null && emptySlots !== null ? `（空余 ${emptySlots}/${slotsTotal} 格）` : '';
            text = `查看了${coordMid}的${containerZh}，里面目前有：${inspected.summary}${slotNote}。`;
          } else {
            let partialNote = '';
            if (out['partial'] === true) {
              const pReasonCn = firstPartialReason !== '' ? formatMcOutcomeReason(firstPartialReason) : null;
              partialNote = pReasonCn !== null ? `（仅部分完成：${pReasonCn}）` : '（仅部分完成，仍有未转移物品）';
            }
            if (modeRaw === 'fetch' || modeRaw === 'withdraw') {
              text = `已经从${coordMid}的${containerZh}取出 ${itemsText} 啦${partialNote}。`;
            } else {
              text = `已经把 ${itemsText} 存进${coordMid}的${containerZh}啦${partialNote}。`;
            }
          }
        } else if (input.state === 'failed') {
          if (reason === 'container_full') {
            text = `${coordStart}${containerZh}已经装满，没法再放入 ${itemsText}。`;
          } else if (reason === 'item_not_in_chest') {
            let remHint = '';
            if (Array.isArray(out['remainingInContainer'])) {
              const rem = formatMcItemArraySummary(out['remainingInContainer'], 6);
              remHint = rem.totalKinds > 0 ? `（容器内现有：${rem.summary}）` : '（容器目前是空的）';
            }
            text = `${coordStart}${containerZh}里目前没有足够的 ${itemsText} 可取${remHint}。`;
          } else if (reason === 'item_not_in_inventory' || reason === 'nothing_to_store') {
            text = `背包里没有需要存入${containerZh}的多余物品。`;
          } else if (reason === 'inventory_full') {
            text = `背包已满，暂时没法从${containerZh}取出更多物品。`;
          } else if (reason === 'no_chest_found') {
            text = '附近暂时没有找到可用的箱子或木桶。';
          } else if (reason === 'out_of_autonomy_radius') {
            text = '目标箱子超出了当前安全活动范围，没法过去操作。';
          } else {
            const reasonCn = formatMcOutcomeReason(
              reason,
              typeof out['detail'] === 'string' ? out['detail'] : null,
            );
            text = `存取${containerZh}没能顺利完成${reasonCn !== null ? `：${reasonCn}` : ''}。`;
          }
        }
        break;
      }

      case 'smelt-item': {
        const furnaceZh = formatMcContainerTypeName(
          typeof out['containerType'] === 'string' ? out['containerType'] : 'furnace',
        );
        const coords = formatMcBlockCoords(out['position']);
        const coordPart = coords !== '' ? ` ${coords}` : '';
        const coordStart = coords !== '' ? `${coords}的` : '';
        const inputName = typeof out['inputItem'] === 'string' ? out['inputItem'] : '';
        const outputName = typeof out['outputItem'] === 'string' ? out['outputItem'] : '';
        const fuelName = typeof out['fuelItem'] === 'string' ? out['fuelItem'] : '';
        const smeltedCount = typeof out['smeltedCount'] === 'number' ? out['smeltedCount'] : 0;
        const loadedCount = typeof out['loadedInputCount'] === 'number' ? out['loadedInputCount'] : 0;
        const fuelLoaded = typeof out['loadedFuelCount'] === 'number' ? out['loadedFuelCount'] : 0;
        const prevOutRec = asRecord(out['previousOutput'] ?? null);
        const prevOutName = typeof prevOutRec['itemName'] === 'string' ? prevOutRec['itemName'] : '';
        const prevOutCount =
          typeof prevOutRec['count'] === 'number' && Number.isFinite(prevOutRec['count'])
            ? prevOutRec['count']
            : 0;
        const prevHint =
          prevOutName !== '' && prevOutCount > 0
            ? `（并顺手取出原有成品 ${formatMcReadableItemName(prevOutName)}×${prevOutCount}）`
            : '';
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const inZh = formatMcReadableItemName(inputName || '原料');
        const outZh = formatMcReadableItemName(outputName || inputName || '成品');
        const fuelZh = formatMcReadableItemName(fuelName || '燃料');
        const fuelHint = fuelLoaded > 0 && fuelName !== '' ? `（补充燃料 ${fuelZh}×${fuelLoaded}）` : '';

        const furnaceRec = asRecord(out['furnace'] ?? null);
        const furnaceIn = parseMcSlotItem(furnaceRec['input']);
        const furnaceFuel = parseMcSlotItem(furnaceRec['fuel']);
        const furnaceOut = parseMcSlotItem(furnaceRec['output']);
        const furnaceBurning = furnaceRec['burning'] === true;
        const furnaceSummary = formatMcFurnaceSnapshotSummary(out['furnace']);

        let leftoverHint = '';
        if (furnaceIn !== null) {
          const leftInText = `${formatMcReadableItemName(furnaceIn.itemName)}×${furnaceIn.count}`;
          if (!furnaceBurning && furnaceFuel === null && !(loadedCount > 0 && fuelLoaded > 0 && smeltedCount === 0)) {
            leftoverHint += `；注意炉内还留有原料 ${leftInText}（燃料已耗尽停火）`;
          } else if (smeltedCount > 0) {
            leftoverHint += `；炉内仍有 ${leftInText} 正在后台继续烧炼（不用干等，可以先去忙别的，烧完再顺路用 take_output 一次取回）`;
          }
        }
        if (furnaceOut !== null) {
          leftoverHint += `，成品槽还有 ${formatMcReadableItemName(furnaceOut.itemName)}×${furnaceOut.count}`;
        }

        if (input.state === 'outcome-unknown') {
          text = `刚才操作${coordPart}的${furnaceZh}后状态还不确定，我先核对一下槽位。`;
        } else if (input.state === 'succeeded') {
          if (status === 'inspected') {
            text =
              furnaceSummary !== null
                ? `已经查看${coordPart}的${furnaceZh}：${furnaceSummary}。`
                : `已经查看${coordPart}的${furnaceZh}当前槽位与烧炼进度。`;
          } else if (status === 'taken_all' || status === 'empty') {
            const takenAllEntries = [
              parseMcSlotItem(out['takenOutput']),
              parseMcSlotItem(out['takenInput']),
              parseMcSlotItem(out['takenFuel']),
            ].filter((x): x is { readonly itemName: string; readonly count: number } => x !== null);
            if (takenAllEntries.length > 0) {
              const partialSuffix = out['partial'] === true ? '（背包空间不足，炉内仍有剩余）' : '';
              text = `已经清空并从${coordPart}的${furnaceZh}取回：${formatMcItemCountList(takenAllEntries)}${partialSuffix}。`;
            } else {
              text = `查看了${coordPart}的${furnaceZh}，炉内本来就是空的，没有可取回的物品。`;
            }
          } else if (status === 'taken_fuel') {
            const tf = parseMcSlotItem(out['takenFuel']);
            const tfText = tf !== null ? `${formatMcReadableItemName(tf.itemName)}×${tf.count}` : `${fuelZh}`;
            text = `已经从${coordPart}的${furnaceZh}燃料槽取回 ${tfText}${furnaceSummary !== null ? `（当前：${furnaceSummary}）` : ''}。`;
          } else if (status === 'empty_fuel') {
            text = `${coordStart}${furnaceZh}的燃料槽目前是空的，没有可取回的燃料${furnaceSummary !== null ? `（${furnaceSummary}）` : ''}。`;
          } else if (status === 'empty_output') {
            text =
              furnaceSummary !== null
                ? `${coordStart}${furnaceZh}目前没有可取的成品（${furnaceSummary}）。`
                : `${coordStart}${furnaceZh}目前没有已烧好的成品可取。`;
          } else if (smeltedCount > 0) {
            text = `已经在${coordPart}的${furnaceZh}烧炼并取出 ${outZh}×${smeltedCount}${fuelHint}${prevHint}${leftoverHint}。`;
          } else if (loadedCount > 0) {
            const bgHint =
              !furnaceIn || furnaceBurning || furnaceFuel !== null || (loadedCount > 0 && fuelLoaded > 0)
                ? '熔炉已在后台自动烧炼，可以先去忙别的，过会儿顺路用 take_output 一次取回'
                : '正在烧炼中';
            text = `已经把 ${inZh}×${loadedCount} 装进${coordPart}的${furnaceZh}${fuelHint}${prevHint}，${bgHint}${leftoverHint}。`;
          } else if (prevOutName !== '' && prevOutCount > 0) {
            text = `已经从${coordPart}的${furnaceZh}取出原有成品 ${formatMcReadableItemName(prevOutName)}×${prevOutCount}${fuelHint}${leftoverHint}。`;
          } else {
            text =
              furnaceSummary !== null
                ? `已经查看${coordPart}的${furnaceZh}（${furnaceSummary}）。`
                : `已经在${coordPart}的${furnaceZh}完成一次检查与照看。`;
          }
        } else if (input.state === 'failed') {
          if (reason === 'unsafe_fuel_rejected') {
            const detailHint =
              typeof out['detail'] === 'string' && out['detail'].includes('ignoreDanger')
                ? '；若确认仍要执行，带 ignoreDanger: true 调用即可'
                : '';
            text = `为了保护装备和物资，拒绝拿 ${fuelZh} 当${furnaceZh}燃料${detailHint}。`;
          } else if (reason === 'no_furnace_found') {
            text = '附近没有找到可用的熔炉、高炉或烟熏炉。';
          } else if (reason === 'missing_fuel') {
            text = `背包和炉内都没有可用安全燃料，没法生火烧炼 ${inZh}。`;
          } else if (reason === 'missing_input') {
            text = '没有指定要烧炼的原料或目标物品。';
          } else if (reason === 'missing_input_item') {
            text = `背包里没有可放入烧炼的 ${inZh}。`;
          } else if (reason === 'incompatible_furnace_type') {
            text = `${furnaceZh}不支持烧炼 ${inZh}，需要换对应炉型。`;
          } else if (reason === 'inventory_full' || reason === 'inventory_full_output_blocked') {
            text =
              out['mode'] === 'take_fuel'
                ? `背包已满，暂时取不出${furnaceZh}燃料槽里的燃料。`
                : `背包已满，暂时取不出${furnaceZh}里的成品 ${outZh}。`;
          } else if (reason === 'furnace_busy_different_input') {
            if (furnaceIn !== null) {
              const burnNote = !furnaceBurning && furnaceFuel === null ? '（燃料已耗尽）' : '';
              text = `${coordStart}${furnaceZh}的原料槽正占着 ${formatMcReadableItemName(furnaceIn.itemName)}×${furnaceIn.count}${burnNote}，没法直接放入 ${inZh}；可先继续烧完它，或用清空模式（take_all）取回炉内物品。`;
            } else {
              text = `${coordStart}${furnaceZh}的原料槽正被其它原料占用，没法直接放入 ${inZh}；可用清空模式（take_all）取回炉内物品后再装料。`;
            }
          } else if (reason === 'furnace_fuel_slot_occupied') {
            const fuelOccNote =
              furnaceFuel !== null
                ? `（占槽物品：${formatMcReadableItemName(furnaceFuel.itemName)}×${furnaceFuel.count}）`
                : '';
            text = `${coordStart}${furnaceZh}的燃料槽当前被其它物品占用了${fuelOccNote}，没法直接装入燃料；可用取燃料模式（take_fuel）或清空模式（take_all）取回后再试。`;
          } else if (reason === 'out_of_autonomy_radius') {
            text = '目标熔炉超出当前安全活动范围，无法过去操作。';
          } else {
            const reasonCn = formatMcOutcomeReason(
              reason,
              typeof out['detail'] === 'string' ? out['detail'] : null,
            );
            text = `${furnaceZh}烧炼没能完成：${reasonCn ?? '操作受阻'}。`;
          }
        }
        break;
      }

      case 'interact-block': {
        const coords = formatMcBlockCoords(out['position']);
        const coordPart = coords !== '' ? ` ${coords}` : '';
        const coordStart = coords !== '' ? `${coords}的` : '';
        const blockZh =
          typeof out['blockName'] === 'string' && out['blockName'].trim() !== ''
            ? formatMcReadableName(out['blockName'], 'block')
            : '交互方块';
        const openVal = typeof out['open'] === 'boolean' ? out['open'] : null;
        const changedVal = typeof out['changed'] === 'boolean' ? out['changed'] : null;
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const detail = typeof out['detail'] === 'string' ? out['detail'] : null;
        if (input.state === 'succeeded') {
          if (status === 'sign_updated' || out['signUpdated'] === true) {
            const sideHint =
              out['frontUpdated'] === true && out['backUpdated'] === true
                ? '正反两面'
                : out['backUpdated'] === true || out['back'] === true
                  ? '背面'
                  : '正面';
            text = `已经把文字写到${coordPart}的${blockZh}（${sideHint}）上啦。`;
          } else if (changedVal === false && openVal !== null) {
            text = `${coordStart}${blockZh}本来就是${openVal ? '打开' : '关闭'}状态。`;
          } else if (openVal !== null) {
            text = `已经把${coordPart}的${blockZh}${openVal ? '打开' : '关上'}啦。`;
          } else {
            text = `已经操作好${coordPart}的${blockZh}。`;
          }
        } else if (input.state === 'failed') {
          const reasonCn = formatMcOutcomeReason(reason, detail);
          text = `没能操作${coordStart}${blockZh}：${reasonCn ?? '目标暂不可交互'}。`;
        }
        break;
      }

      case 'use-item-on-block': {
        const usedCount = typeof out['usedCount'] === 'number' ? out['usedCount'] : 0;
        const totalReq = typeof out['totalRequested'] === 'number' ? out['totalRequested'] : usedCount;
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const detail = typeof out['detail'] === 'string' ? out['detail'] : null;
        if (input.state === 'succeeded') {
          text = `已经对 ${usedCount} 处目标方块完成物品使用操作。`;
        } else if (input.state === 'failed') {
          const reasonCn = formatMcOutcomeReason(reason, detail);
          text =
            usedCount > 0
              ? `已对 ${usedCount}/${totalReq} 处目标方块完成操作，其余遇阻：${reasonCn ?? '操作未完全成功'}。`
              : `没能对目标方块使用物品：${reasonCn ?? '目标暂不可操作'}。`;
        }
        break;
      }

      case 'eat-food': {
        const rawItem = typeof out['itemName'] === 'string' && out['itemName'] !== '' ? out['itemName'] : '';
        const foodZh = rawItem !== '' ? formatMcReadableName(rawItem, 'item') : '熟食';
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const rawFoodInBag = Array.isArray(out['rawFoodInBag']) ? out['rawFoodInBag'] : [];
        if (input.state === 'succeeded') {
          text =
            status === 'already_full'
              ? '现在肚子还是满的，暂时不用再吃东西。'
              : `刚吃了${foodZh}补充体力。`;
        } else if (input.state === 'failed') {
          if (reason === 'no_safe_food' && rawFoodInBag.length > 0) {
            text = '背包里暂时没有熟食，只有生肉；烤熟更顶饱，饿急了也可以直接指定生肉吃掉垫肚子。';
          } else if (reason === 'no_safe_food') {
            text = '背包里没有可直接安全食用的食物。';
          } else {
            const reasonCn = formatMcOutcomeReason(reason);
            text = reasonCn ? `刚才想吃东西没成功：${reasonCn}。` : '刚才没能顺利吃上东西。';
          }
        }
        break;
      }

      case 'build-temp-shelter': {
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const coordText = formatMcBlockCoords(out['position']);
        const coordPart = coordText ? `在 ${coordText}` : '';
        const tier = typeof out['tier'] === 'string' ? out['tier'] : '';
        const torches = typeof out['torchesPlaced'] === 'number' ? out['torchesPlaced'] : 0;
        const slept = out['slept'] === true;
        if (input.state === 'succeeded') {
          const torchHint = torches > 0 ? `，并插上了 ${torches} 支火把` : '';
          if (tier === 'L2_crafted_bed') {
            const bedZh = formatMcReadableItemName(
              typeof out['bedItem'] === 'string' ? out['bedItem'] : 'bed',
            );
            text = slept
              ? `已经${coordPart}做好并摆好 ${bedZh} 躺下过夜休息了。`
              : `已经${coordPart}做好并摆好 ${bedZh}。`;
          } else if (tier === 'L2_bed_in_shelter') {
            const bedZh = formatMcReadableItemName(
              typeof out['bedItem'] === 'string' ? out['bedItem'] : 'bed',
            );
            text = slept
              ? `已经在${coordPart}附近的已有掩体里放好 ${bedZh} 躺下过夜休息了。`
              : `已经在${coordPart}附近的已有掩体里放好 ${bedZh} 暂避。`;
          } else if (tier === 'L1_existing_bed') {
            text = `已经${coordPart}找到现成的床位准备过夜${torchHint}${slept ? '并躺下休息' : ''}。`;
          } else if (tier === 'L1_existing_shelter') {
            text = `已经${coordPart}进到附近已有的封闭掩体暂避（未新建小屋）${torchHint}${slept ? '，顺便躺下休息' : ''}。`;
          } else if (tier === 'L3_hillside_burrow') {
            text = `已在野外${coordPart}沿着山壁挖好避难洞穴${torchHint}${slept ? '，顺便躺下过夜了' : ''}。`;
          } else if (tier === 'L3_enclosed_hut') {
            text =
              out['doorPlaced'] === false
                ? `已在野外${coordPart}搭好封闭临时避难小屋并封好出入口${torchHint}。`
                : `已在野外${coordPart}搭好带顶加木门的临时避难小屋${torchHint}。`;
          } else {
            text = `已经${coordPart}进到掩体处暂避${torchHint}${slept ? '并躺下休息' : ''}。`;
          }
        } else if (input.state === 'failed') {
          if (reason === 'player_structure_nearby') {
            const rawDetail = typeof out['detail'] === 'string' ? out['detail'] : null;
            const dangerNote =
              rawDetail !== null && rawDetail.includes('ignoreDanger')
                ? '（若确认仍要继续，可在重试时传入 ignoreDanger: true 放行）'
                : '';
            const rawStruct = typeof out['structure'] === 'string' ? out['structure'].trim() : '';
            const structCn = rawStruct ? formatMcReadableName(rawStruct, 'block') : '';
            if (structCn && coordText) {
              text = `这次准备临时庇护所没有成功：附近检测到疑似玩家的建筑（${structCn}，位于 ${coordText}），自动避让未动工${dangerNote}。`;
            } else if (structCn) {
              text = `这次准备临时庇护所没有成功：附近检测到疑似玩家的建筑（${structCn}），自动避让未动工${dangerNote}。`;
            } else if (coordText) {
              text = `这次准备临时庇护所没有成功：在 ${coordText} 附近检测到疑似玩家的建筑，自动避让未动工${dangerNote}。`;
            } else {
              const reasonCn = formatMcOutcomeReason(reason, rawDetail);
              text = reasonCn
                ? `这次准备临时庇护所没有成功：${reasonCn}。`
                : '这次没能顺利搭好临时庇护所。';
            }
          } else {
            const reasonCn = formatMcOutcomeReason(
              reason,
              typeof out['detail'] === 'string' ? out['detail'] : null,
            );
            text = reasonCn
              ? `这次准备临时庇护所没有成功：${reasonCn}。`
              : '这次没能顺利搭好临时庇护所。';
          }
        }
        break;
      }

      case 'build-blueprint': {
        const bpIdRaw = typeof out['id'] === 'string' ? sanitizeMcSingleLineText(out['id']) : '';
        const bpLabelRaw = typeof out['label'] === 'string' ? sanitizeMcSingleLineText(out['label']) : '';
        const bpLabel =
          bpLabelRaw !== '' ? bpLabelRaw : bpIdRaw !== '' ? `蓝图(${bpIdRaw})` : '蓝图建筑';
        const integrityObj =
          out['integrity'] !== null && typeof out['integrity'] === 'object' && !Array.isArray(out['integrity'])
            ? (out['integrity'] as Record<string, unknown>)
            : null;
        const asFiniteNonNeg = (v: unknown): number | null =>
          typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : null;
        const placed = asFiniteNonNeg(out['placedCount']);
        const cleared = asFiniteNonNeg(out['clearedCount']);
        const remaining =
          asFiniteNonNeg(out['remainingCount']) ?? asFiniteNonNeg(integrityObj?.['missingCount']);
        const wrongCount =
          asFiniteNonNeg(out['wrongCount']) ?? asFiniteNonNeg(integrityObj?.['wrongCount']) ?? 0;
        const orientMismatches = asFiniteNonNeg(out['orientationMismatchCount']) ?? 0;
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const detail = typeof out['detail'] === 'string' ? out['detail'] : null;
        const reasonCn = formatMcOutcomeReason(reason, detail);
        const formatBlueprintSamples = (rawList: unknown, kind: 'missing' | 'wrong'): string => {
          if (!Array.isArray(rawList) || rawList.length === 0) return '';
          const items: string[] = [];
          for (const entry of rawList) {
            if (items.length >= 8) break;
            if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
            const rec = entry as Record<string, unknown>;
            const coord = formatMcBlockCoords(rec);
            if (coord === '') continue;
            const expRaw = typeof rec['expected'] === 'string' ? rec['expected'].trim() : '';
            const expCn = expRaw !== '' ? formatMcReadableName(expRaw, 'block') : '方块';
            if (kind === 'wrong') {
              const actRaw = typeof rec['actual'] === 'string' ? rec['actual'].trim() : '';
              const actCn = actRaw !== '' ? formatMcReadableName(actRaw, 'block') : '';
              if (rec['mismatchKind'] === 'orientation') {
                items.push(`${coord} 朝向待调(${expCn})`);
              } else if (actCn !== '') {
                items.push(`${coord} 应为${expCn}/实为${actCn}`);
              } else {
                items.push(`${coord} 应为${expCn}`);
              }
            } else {
              items.push(`${coord} 缺${expCn}`);
            }
          }
          return items.join('、');
        };
        const missingSampleText = formatBlueprintSamples(out['missingSamples'], 'missing');
        const wrongSampleText = formatBlueprintSamples(out['wrongSamples'], 'wrong');
        const sampleParts: string[] = [];
        if (missingSampleText !== '') {
          const missAirTotal = asFiniteNonNeg(out['missingAirCount']) ?? remaining;
          sampleParts.push(
            `缺块样本：${missingSampleText}${missAirTotal !== null && missAirTotal > 8 ? ' 等' : ''}`,
          );
        }
        if (wrongSampleText !== '') {
          sampleParts.push(`错块样本：${wrongSampleText}${wrongCount > 8 ? ' 等' : ''}`);
        }
        const sampleSuffix = sampleParts.length > 0 ? `；${sampleParts.join('；')}` : '';
        if (input.state === 'succeeded') {
          const placedNum = placed ?? 0;
          const remainingNum = remaining ?? 0;
          text =
            remainingNum === 0 && orientMismatches === 0
              ? `${bpLabel} 已经按蓝图全部建造并核验完毕啦（本轮新放置 ${placedNum} 块）。`
              : `${bpLabel} 已推进施工 ${placedNum} 块${remainingNum > 0 ? `，还差 ${remainingNum} 块待补${wrongCount > 0 ? `（含 ${wrongCount} 块错块待拆换）` : ''}` : ''}${orientMismatches > 0 ? `（另有 ${orientMismatches} 块朝向待调整）` : ''}${sampleSuffix}。`;
        } else if (input.state === 'failed') {
          const prefixParts: string[] = [];
          if (cleared !== null && cleared > 0) prefixParts.push(`已清拆 ${cleared} 块`);
          if (placed !== null) prefixParts.push(`已放 ${placed} 块`);
          const lead = prefixParts.join('、');
          const summaryParts: string[] = [];
          if (lead !== '') summaryParts.push(lead);
          if (remaining !== null) summaryParts.push(`尚余 ${remaining} 块`);
          if (wrongCount > 0) summaryParts.push(`含 ${wrongCount} 块错块待拆换`);
          const detailParen = summaryParts.length > 0 ? `（${summaryParts.join('，')}）` : '';
          text = `${bpLabel} 建造未能全部完成${detailParen}${reasonCn !== null ? `：${reasonCn}` : ''}${sampleSuffix}。`;
        }
        break;
      }

      case 'place-blocks': {
        const placed = typeof out['placedCount'] === 'number' ? Math.max(0, Math.floor(out['placedCount'])) : 0;
        const failedCnt = typeof out['failedCount'] === 'number' ? Math.max(0, Math.floor(out['failedCount'])) : 0;
        const signedCnt = Array.isArray(out['signedPositions']) ? out['signedPositions'].length : 0;
        const itemRaw =
          typeof out['blockName'] === 'string' && out['blockName'] !== ''
            ? out['blockName']
            : typeof out['itemName'] === 'string' && out['itemName'] !== ''
              ? out['itemName']
              : typeof out['material'] === 'string'
                ? out['material']
                : '';
        const itemCn = itemRaw !== '' ? formatMcReadableName(itemRaw, 'block') : '方块';
        const reasonCn = formatMcOutcomeReason(
          typeof out['reason'] === 'string' ? out['reason'] : '',
          typeof out['detail'] === 'string' ? out['detail'] : null,
        );
        const signNote = signedCnt > 0 ? `（并已为 ${signedCnt} 块告示牌题字）` : '';
        if (input.state === 'succeeded') {
          text = `已经按要求摆放好了 ${placed} 块${itemCn}${signNote}${failedCnt > 0 ? `（另有 ${failedCnt} 处未放下）` : ''}。`;
        } else if (input.state === 'failed') {
          text = `搭建${itemCn}未能完成（已放 ${placed} 块${signNote}）${reasonCn !== null ? `：${reasonCn}` : ''}。`;
        }
        break;
      }

      case 'fight-hostile': {
        const targetRaw = typeof out['targetName'] === 'string' ? out['targetName'] : '';
        const targetCn = targetRaw !== '' ? formatMcReadableName(targetRaw, 'entity') : '敌对生物';
        const defeated = typeof out['defeated'] === 'number' ? out['defeated'] : out['killed'] === true ? 1 : 0;
        const reason = typeof out['reason'] === 'string' ? out['reason'] : '';
        const reasonCn = formatMcOutcomeReason(
          reason,
          typeof out['detail'] === 'string' ? out['detail'] : null,
        );
        if (input.state === 'succeeded') {
          text = defeated > 0 ? `已经解决掉那只${targetCn}，周围暂时安全了。` : `交战处理完${targetCn}啦。`;
        } else if (input.state === 'failed') {
          text =
            reason === 'retreated' || reason === 'low_hp'
              ? `对抗${targetCn}时状态吃紧，我已经先撤出战圈保命。`
              : `与${targetCn}交战没能顺利拿下${reasonCn !== null ? `：${reasonCn}` : ''}。`;
        }
        break;
      }

      case 'hunt-animal': {
        const kills = typeof out['kills'] === 'number' ? Math.max(0, Math.floor(out['kills'])) : 0;
        const drops = typeof out['dropsPicked'] === 'number' ? Math.max(0, Math.floor(out['dropsPicked'])) : 0;
        const speciesRaw = typeof out['species'] === 'string' ? out['species'] : '';
        const speciesCn = speciesRaw !== '' ? formatMcReadableName(speciesRaw, 'entity') : '野生动物';
        const reasonCn = formatMcOutcomeReason(
          typeof out['reason'] === 'string' ? out['reason'] : '',
          typeof out['detail'] === 'string' ? out['detail'] : null,
        );
        if (input.state === 'succeeded') {
          text = `野外打猎收获了 ${kills} 只${speciesCn}，捡到 ${drops} 份肉食与掉落物。`;
        } else if (input.state === 'failed') {
          text = `这趟出门打猎${speciesCn}没能成行${reasonCn !== null ? `：${reasonCn}` : ''}。`;
        }
        break;
      }

      case 'harvest-crops': {
        const harvested = typeof out['harvested'] === 'number' ? Math.max(0, Math.floor(out['harvested'])) : 0;
        const replanted = typeof out['replanted'] === 'number' ? Math.max(0, Math.floor(out['replanted'])) : 0;
        const reasonCn = formatMcOutcomeReason(
          typeof out['reason'] === 'string' ? out['reason'] : '',
          typeof out['detail'] === 'string' ? out['detail'] : null,
        );
        if (input.state === 'succeeded') {
          text = `一共收割了 ${harvested} 株成熟庄稼${replanted > 0 ? `，并顺手补种好了 ${replanted} 处` : ''}。`;
        } else if (input.state === 'failed') {
          text = `农田收割没能顺利收完${reasonCn !== null ? `：${reasonCn}` : ''}。`;
        }
        break;
      }

      case 'move-direction': {
        const moved = typeof out['movedDistance'] === 'number' ? Math.round(out['movedDistance'] * 10) / 10 : null;
        const reasonCn = formatMcOutcomeReason(
          typeof out['reason'] === 'string' ? out['reason'] : '',
          typeof out['detail'] === 'string' ? out['detail'] : null,
        );
        if (input.state === 'succeeded') {
          text = moved !== null ? `已经朝指定方向移动了约 ${moved} 格。` : '已经朝指定方向移动到位了。';
        } else if (input.state === 'failed') {
          text = `朝指定方向移动时路上遇阻${reasonCn !== null ? `：${reasonCn}` : ''}。`;
        }
        break;
      }

      case 'equip-item': {
        const itemRaw = typeof out['itemName'] === 'string' ? out['itemName'] : '';
        const itemCn = itemRaw !== '' ? formatMcReadableName(itemRaw, 'item') : '物品';
        const dest = typeof out['destination'] === 'string' ? out['destination'] : '';
        const destCn = dest === 'off-hand' ? '副手' : dest === 'hand' ? '主手' : '身上';
        const reasonCn = formatMcOutcomeReason(
          typeof out['reason'] === 'string' ? out['reason'] : '',
          typeof out['detail'] === 'string' ? out['detail'] : null,
        );
        if (input.state === 'succeeded') {
          text = `已经把${itemCn}装备到${destCn}啦。`;
        } else if (input.state === 'failed') {
          text = `切换装备${itemCn}时没能戴上${reasonCn !== null ? `：${reasonCn}` : ''}。`;
        }
        break;
      }

      case 'run-sequence': {
        const completed = typeof out['completedSteps'] === 'number' ? Math.max(0, Math.floor(out['completedSteps'])) : 0;
        const total = typeof out['totalSteps'] === 'number' ? Math.max(0, Math.floor(out['totalSteps'])) : 0;
        const failedStep = typeof out['failedStep'] === 'string' ? out['failedStep'] : '';
        const failedCn = failedStep !== '' ? formatMcBehaviorLabel(failedStep) : '';
        const reasonCn = formatMcOutcomeReason(
          typeof out['reason'] === 'string' ? out['reason'] : '',
          typeof out['detail'] === 'string' ? out['detail'] : null,
        );
        if (input.state === 'succeeded') {
          text = total > 0 ? `这串动作序列已全部按顺序做完（共 ${completed}/${total} 步）。` : '动作序列已经顺利执行完啦。';
        } else if (input.state === 'failed') {
          text = `动作序列执行到 ${completed}/${total || '?'} 步${failedCn !== '' ? `（${failedCn}）` : ''}停下来了${reasonCn !== null ? `：${reasonCn}` : ''}。`;
        }
        break;
      }

      default:
        return null;
    }

    if (text === null) return null;

    const scopeKey = input.scopeKey ?? input.entityId;
    const state = this.#ensureState(scopeKey);
    if (input.bypassCooldown !== true && !this.#tryConsumeCooldown(state, 'activity.outcome', input.nowMs)) {
      return null;
    }

    const nextId = input.nextId ?? ((p: string) => this.#nextId(p));
    return {
      id: `nar-${input.nowMs}-${nextId('n')}`,
      entityId: input.entityId,
      eventKey: `narrative:${input.entityId}:activity.outcome:${input.behaviorName}:${input.state}:${input.nowMs}`,
      category: 'activity.outcome',
      domain: 'activity',
      salience: 'high',
      memoryHint: 'highlight',
      salienceReason: `活动结果汇报（${formatMcBehaviorLabel(input.behaviorName)}）`,
      text,
      occurredAt: input.occurredAt,
      data: {
        category: 'activity.outcome',
        behaviorName: input.behaviorName,
        state: input.state,
        status,
      },
    };
  }

  /** 读取当前实体已缓存的状态槽文本（供动态提示词上下文使用）。 */
  currentSlots(scopeKey: string): {
    readonly selfVitals: string | null;
    readonly sceneNearby: string | null;
  } {
    return {
      selfVitals: this.#slotEmitter.lastText(scopeKey, 'self.vitals'),
      sceneNearby: this.#slotEmitter.lastText(scopeKey, 'scene.nearby'),
    };
  }

  /** 清理单个实体/身体的全部状态槽与叙事状态（离服/断线/死亡时调用）。 */
  clearBody(scopeKey: string): void {
    this.#states.delete(scopeKey);
    this.#slotEmitter.clearScope(scopeKey);
  }

  /** 清理全部实体状态。 */
  clearAll(): void {
    this.#states.clear();
    this.#slotEmitter.clearAll();
  }

  #nextId(prefix: string): string {
    this.#seq += 1;
    return `${prefix}-${this.#seq}`;
  }

  #ensureState(scopeKey: string): BodyNarrativeState {
    let state = this.#states.get(scopeKey);
    if (state === undefined) {
      state = createBodyState();
      this.#states.set(scopeKey, state);
    }
    return state;
  }

  #tryConsumeCooldown(
    state: BodyNarrativeState,
    category: McNarrativeCategory,
    nowMs: number,
  ): boolean {
    const until = state.cooldownUntil[category] ?? 0;
    if (nowMs < until) return false;
    state.cooldownUntil[category] = nowMs + this.#cooldowns[category];
    return true;
  }

  #pruneTrackedPlayers(
    state: BodyNarrativeState,
    seenNow: ReadonlySet<string>,
    nowMs: number,
  ): void {
    for (const [key, tracked] of state.trackedPlayers) {
      if (seenNow.has(key)) continue;
      if (!tracked.wasClose && nowMs - tracked.lastSeenMs > TRACKED_PLAYER_STALE_MS) {
        state.trackedPlayers.delete(key);
      }
    }
    if (state.trackedPlayers.size > MAX_TRACKED_PLAYERS) {
      const candidates = [...state.trackedPlayers.entries()]
        .filter(([k]) => !seenNow.has(k))
        .sort((a, b) => a[1].lastSeenMs - b[1].lastSeenMs);
      let excess = state.trackedPlayers.size - MAX_TRACKED_PLAYERS;
      for (const [key] of candidates) {
        if (excess <= 0) break;
        state.trackedPlayers.delete(key);
        excess -= 1;
      }
    }
  }
}
